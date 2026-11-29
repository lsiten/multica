import { create } from "zustand";
import type { QueryClient } from "@tanstack/react-query";
import { randomUUID } from "expo-crypto";
import {
  MAX_HANDOFF_STATUS_FAILURES,
  handoffDirectoryConfirmation,
  handoffStatusActivity,
  retryableHandoffStatusError,
  workspaceHandoffRequestSchema,
  type WorkspaceHandoffRequest,
  type WorkspaceHandoffStatus,
  type HandoffDirectoryConfirmation,
  type HandoffStatusActivity,
} from "@multica/core/types/workspace-handoff";
import { api, ApiError, type WorkspaceHandoffCommand } from "@/data/api";
import { useAuthStore } from "@/data/auth-store";
import type { ProjectDirectorySource } from "@/data/project-directory";
import { selectionEndpoint, type HandoffDestination, type HandoffSelection } from "@/data/project-handoff";
import { retainHandoffProgress } from "@/data/project-handoff-progress";
import { invalidateProjectDirectories, projectDirectoryKey } from "@/data/queries/project-directory";

type Action = WorkspaceHandoffCommand["action"];
type Problem = "start_unconfirmed" | "status_unconfirmed" | "cancel_unconfirmed" | "move_unconfirmed" | "rejected";
type Attempt = {
  readonly selection: HandoffSelection;
  readonly target: HandoffDestination;
  readonly request: WorkspaceHandoffRequest;
  readonly receipt?: WorkspaceHandoffStatus;
  readonly directoryConfirmation?: HandoffDirectoryConfirmation;
  readonly problem?: Problem;
  readonly pending?: Action;
  readonly activity: HandoffStatusActivity;
  readonly statusFailures: number;
  readonly statusRetryAt?: number;
  readonly starts: number;
  readonly moveRequested?: boolean;
};

export const useProjectHandoffAttempts = create<Readonly<Record<string, Attempt>>>(() => ({}));

function handoffScope(source: ProjectDirectorySource) {
  return [...projectDirectoryKey(source), source.chatSessionId] as const;
}

export function projectHandoffKey(selection: HandoffSelection) {
  return JSON.stringify([...handoffScope(selection.source), selection.fileId, selection.intent]);
}

export function findUnfinishedProjectHandoff(
  attempts: Readonly<Record<string, Attempt>>,
  source: ProjectDirectorySource,
) {
  const scope = JSON.stringify(handoffScope(source));
  return Object.values(attempts).find((attempt) =>
    attempt.problem !== "rejected" && !isFinishedProjectHandoff(attempt) &&
    JSON.stringify(handoffScope(attempt.selection.source)) === scope,
  );
}

export function isActiveHandoff(attempt: Attempt) {
  return attempt.receipt?.state === "starting" || attempt.receipt?.state === "receiving";
}

export function canCompleteProjectHandoff(attempt: Attempt) {
  return attempt.selection.intent === "move" && (!attempt.selection.directory || attempt.request.prepare_folder_move === true) && !attempt.pending &&
    !attempt.problem && attempt.receipt?.state === "copied" && !attempt.receipt.error;
}

export function canCancelProjectHandoff(attempt: Attempt) {
  return attempt.target.cancellable && (!attempt.pending || attempt.pending === "status") && !attempt.moveRequested &&
    (attempt.problem === "start_unconfirmed" ||
      (!attempt.problem && (isActiveHandoff(attempt) || attempt.receipt?.state === "unknown")));
}

export function isFinishedProjectHandoff(attempt: Attempt) {
  return !attempt.pending && !attempt.problem &&
    (["failed", "canceled", "moved"].includes(attempt.receipt?.state ?? "") ||
      (attempt.receipt?.state === "copied" && (attempt.selection.intent === "copy" || Boolean(attempt.receipt.error))));
}

export function beginProjectHandoff(selection: HandoffSelection, target: HandoffDestination, relativePath: string) {
  const key = projectHandoffKey(selection);
  if (useProjectHandoffAttempts.getState()[key]) return undefined;
  const request = workspaceHandoffRequestSchema.safeParse({
    id: randomUUID(),
    prepare_folder_move: selection.directory && selection.intent === "move" ? true : undefined,
    source: selectionEndpoint(selection, target.sourceRuntimeId),
    destination: {
      runtime_id: target.runtimeId, project_resource_id: target.resourceId, path: target.rootPath, relative_path: relativePath,
    },
  });
  if (!request.success) return undefined;
  const attempt = { selection, target, request: request.data, problem: "start_unconfirmed",
    activity: { idleReads: 0, receivedBytes: 0 }, statusFailures: 0, starts: 0 } as const;
  saveAttempt(key, attempt);
  return key;
}

export function resetProjectHandoff(key: string) {
  const current = useProjectHandoffAttempts.getState()[key];
  if (!current || (!isFinishedProjectHandoff(current) && current.problem !== "rejected")) return;
  useProjectHandoffAttempts.setState((state) => {
    const next = { ...state };
    delete next[key];
    return next;
  }, true);
}

function saveAttempt(key: string, attempt: Attempt) {
  useProjectHandoffAttempts.setState({ [key]: attempt });
}

export async function runProjectHandoff(
  client: QueryClient,
  intent: { readonly key: string; readonly action: Action; readonly signal?: AbortSignal },
) {
  const { key, action, signal } = intent;
  const attempt = useProjectHandoffAttempts.getState()[key];
  if (!attempt || (attempt.pending && !(attempt.pending === "status" && action === "cancel")) || !api.getToken() ||
    useAuthStore.getState().user?.id !== attempt.selection.source.userId) return;
  if (action === "start" && attempt.problem !== "start_unconfirmed") return;
  if (action === "complete" && !canCompleteProjectHandoff(attempt)) return;
  if (action === "cancel" && !canCancelProjectHandoff(attempt)) return;

  const pending = { ...attempt, pending: action };
  saveAttempt(key, pending);
  const { source } = attempt.selection;
  const command: WorkspaceHandoffCommand = action === "start"
    ? { action, request: attempt.request, intent: attempt.selection.intent === "move" ? "move" : undefined }
    : { action, id: attempt.request.id };
  const problems = {
    start: "start_unconfirmed", status: "status_unconfirmed", cancel: "cancel_unconfirmed", complete: "move_unconfirmed",
  } as const;
  const problem = action === "status" ? attempt.problem ?? problems.status : problems[action];
  const starts = action === "start" ? attempt.starts + 1 : attempt.starts;
  const moveRequested = action === "complete" || attempt.moveRequested;
  function settleFailure(error?: unknown) {
    const status = error instanceof ApiError ? error.status : undefined;
    const statusFailures = action === "status" ? attempt.statusFailures + 1 : 0;
    const retryAfterMs = error instanceof ApiError && retryableHandoffStatusError(status) ? error.retryAfterMs : undefined;
    const statusRetryAt = action === "status" ? (retryAfterMs ? Date.now() + retryAfterMs : undefined) : attempt.statusRetryAt;
    const recovering = action === "status" && !attempt.problem && isActiveHandoff(attempt) &&
      statusFailures < MAX_HANDOFF_STATUS_FAILURES && retryableHandoffStatusError(status);
    // A rejected start replay cannot rule out the original admission.
    const rejected = action === "start" && status !== undefined &&
      [400, 401, 403, 404, 409, 422, 501].includes(status) && attempt.starts === 0 && !attempt.receipt;
    saveAttempt(key, { ...attempt, pending: undefined, problem: recovering ? undefined : rejected ? "rejected" : problem,
      statusFailures, statusRetryAt, starts, moveRequested });
  }
  try {
    const receipt = await api.workspaceHandoff(source.workspaceId, command, signal);
    if (useProjectHandoffAttempts.getState()[key] !== pending) return;
    if (signal?.aborted) {
      saveAttempt(key, attempt);
      return;
    }
    if (!receipt) {
      settleFailure();
      return;
    }
    const directoryConfirmation = handoffDirectoryConfirmation(receipt.state, attempt.directoryConfirmation);
    saveAttempt(key, {
      ...attempt, pending: undefined, receipt: retainHandoffProgress(receipt, attempt.receipt), problem: undefined,
      activity: action === "status" ? handoffStatusActivity(receipt, attempt.receipt?.state, attempt.activity) : handoffStatusActivity(receipt),
      statusFailures: 0, statusRetryAt: undefined, starts, moveRequested, directoryConfirmation,
    });
    if (directoryConfirmation !== attempt.directoryConfirmation) {
      const destination = { ...attempt.target, paths: [attempt.request.destination.relative_path] };
      const origin = { ...source, runtimeId: attempt.request.source.runtime_id, paths: [attempt.selection.path] };
      const changes = directoryConfirmation === "copied" ? [destination] : attempt.directoryConfirmation === "copied" ? [origin] : [origin, destination];
      void invalidateProjectDirectories(client, source, changes);
    }
  } catch (error) {
    if (useProjectHandoffAttempts.getState()[key] !== pending) return;
    if (signal?.aborted) {
      saveAttempt(key, attempt);
      return;
    }
    settleFailure(error);
  }
}
