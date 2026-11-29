import { create } from "zustand";
import type { WorkspaceGitHandoffRequest, WorkspaceGitHandoffStatus } from "@multica/core/types/workspace-git-handoff";
import { handoffStatusActivity, MAX_HANDOFF_STATUS_FAILURES, retryableHandoffStatusError, type HandoffStatusActivity } from "@multica/core/types/workspace-handoff";
import { api, ApiError, type GitHandoffCommand } from "@/data/api";
import { useAuthStore } from "@/data/auth-store";
import type { ProjectDirectorySource } from "@/data/project-directory";
import { retainHandoffProgress } from "@/data/project-handoff-progress";
import { projectDirectoryKey } from "@/data/queries/project-directory";

type Action = GitHandoffCommand["action"];
type Problem = "start_unconfirmed" | "status_unconfirmed" | "cancel_unconfirmed" | "rejected";
type GitAttempt = {
  readonly workspaceId: string;
  readonly userId: string;
  readonly request: WorkspaceGitHandoffRequest;
  readonly receipt?: WorkspaceGitHandoffStatus;
  readonly problem?: Problem;
  readonly pending?: Action;
  readonly activity: HandoffStatusActivity;
  readonly statusFailures: number;
  readonly statusRetryAt?: number;
  readonly starts: number;
};

export const useProjectGitAttempts = create<Readonly<Record<string, GitAttempt>>>(() => ({}));

export function gitAttemptKey(source: ProjectDirectorySource, head: string) {
  return JSON.stringify([...projectDirectoryKey(source), source.chatSessionId, head]);
}

export function isActiveGitAttempt(attempt: GitAttempt) {
  return attempt.receipt?.state === "starting" || attempt.receipt?.state === "receiving";
}

export function canCancelGitAttempt(attempt: GitAttempt) {
  return (!attempt.pending || attempt.pending === "status") && (attempt.problem === "start_unconfirmed" ||
    (!attempt.problem && (isActiveGitAttempt(attempt) || attempt.receipt?.state === "unknown")));
}

export function isFinishedGitAttempt(attempt: GitAttempt) {
  return !attempt.pending && (attempt.problem === "rejected" ||
    (!attempt.problem && ["copied", "failed", "canceled"].includes(attempt.receipt?.state ?? "")));
}

export function resetGitAttempt(key: string) {
  const attempt = useProjectGitAttempts.getState()[key];
  if (!attempt || !isFinishedGitAttempt(attempt)) return;
  useProjectGitAttempts.setState((state) => {
    const next = { ...state };
    delete next[key];
    return next;
  }, true);
}

export function beginGitAttempt(source: ProjectDirectorySource, request: WorkspaceGitHandoffRequest, sender = source) {
  const key = gitAttemptKey(source, request.head_oid);
  if (sender.workspaceId !== source.workspaceId || sender.userId !== source.userId ||
    sender.projectId !== source.projectId || sender.resourceId !== source.resourceId ||
    sender.rootPath !== source.rootPath || sender.chatSessionId !== source.chatSessionId) return undefined;
  if (useProjectGitAttempts.getState()[key] || request.source.runtime_id !== sender.runtimeId ||
    request.source.project_resource_id !== source.resourceId || request.source.path !== source.rootPath) return undefined;
  useProjectGitAttempts.setState({
    [key]: {
      workspaceId: source.workspaceId, userId: source.userId, request,
      problem: "start_unconfirmed", activity: { idleReads: 0, receivedBytes: 0 }, statusFailures: 0, starts: 0,
    },
  });
  return key;
}

export async function runGitAttempt({ key, action, signal }: {
  readonly key: string;
  readonly action: Action;
  readonly signal?: AbortSignal;
}) {
  const attempt = useProjectGitAttempts.getState()[key];
  if (!attempt || (attempt.pending && !(attempt.pending === "status" && action === "cancel")) ||
      !api.getToken() || useAuthStore.getState().user?.id !== attempt.userId) return;
  if (action === "start" && attempt.problem !== "start_unconfirmed") return;
  if (action === "cancel" && !canCancelGitAttempt(attempt)) return;
  const pending = { ...attempt, pending: action };
  useProjectGitAttempts.setState({ [key]: pending });
  const command = action === "start"
    ? { action, request: attempt.request } as const
    : { action, id: attempt.request.id } as const;
  const problems = {
    start: "start_unconfirmed", status: "status_unconfirmed", cancel: "cancel_unconfirmed",
  } as const;
  const problem = action === "status" ? attempt.problem ?? problems.status : problems[action];
  const starts = attempt.starts + (action === "start" ? 1 : 0);
  function settleFailure(error?: unknown) {
    const status = error instanceof ApiError ? error.status : undefined;
    const statusFailures = action === "status" ? attempt.statusFailures + 1 : 0;
    const retryAfterMs = error instanceof ApiError && retryableHandoffStatusError(status) ? error.retryAfterMs : undefined;
    const statusRetryAt = action === "status" ? (retryAfterMs ? Date.now() + retryAfterMs : undefined) : attempt.statusRetryAt;
    const recovering = action === "status" && !attempt.problem && isActiveGitAttempt(attempt) &&
      statusFailures < MAX_HANDOFF_STATUS_FAILURES && retryableHandoffStatusError(status);
    const refused = action === "start" && attempt.starts === 0 && status !== undefined &&
      [400, 401, 403, 404, 405, 409, 422, 501].includes(status);
    useProjectGitAttempts.setState({
      [key]: { ...attempt, pending: undefined, problem: recovering ? undefined : refused ? "rejected" : problem,
        statusFailures, statusRetryAt, starts },
    });
  }
  try {
    const receipt = await api.workspaceGitHandoff(attempt.workspaceId, command, signal);
    if (useProjectGitAttempts.getState()[key] !== pending) return;
    if (signal?.aborted) {
      useProjectGitAttempts.setState({ [key]: attempt });
      return;
    }
    if (!receipt) {
      settleFailure();
      return;
    }
    useProjectGitAttempts.setState({
      [key]: {
        ...attempt, pending: undefined, receipt: retainHandoffProgress(receipt, attempt.receipt),
        problem: undefined,
        activity: action === "status" ? handoffStatusActivity(receipt, attempt.receipt?.state, attempt.activity) : handoffStatusActivity(receipt),
        statusFailures: 0, statusRetryAt: undefined, starts,
      },
    });
  } catch (error) {
    if (useProjectGitAttempts.getState()[key] !== pending) return;
    if (signal?.aborted) useProjectGitAttempts.setState({ [key]: attempt });
    else settleFailure(error);
  }
}
