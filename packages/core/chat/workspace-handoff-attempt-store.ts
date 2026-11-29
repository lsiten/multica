"use client";

import { create } from "zustand";
import type { WorkspaceHandoffRequest, WorkspaceHandoffSource } from "../types/workspace-handoff";

type StartPhase = "sending" | "confirmed" | "rejected" | "unconfirmed" | "replay_rejected";
type WorkspaceHandoffAttempt = {
  readonly request: WorkspaceHandoffRequest;
  readonly sourcePath: string;
  readonly cancellable: boolean;
  readonly phase: StartPhase;
  readonly finishUnknown: boolean;
};

export const useWorkspaceHandoffAttemptStore = create<Readonly<Record<string, WorkspaceHandoffAttempt>>>(() => ({}));

export function workspaceHandoffAttemptScope(workspace: string, account: string | undefined, source: WorkspaceHandoffSource, intent: "copy" | "move") {
  return JSON.stringify([workspace, account, intent, source.runtime_id, source.project_resource_id, source.task_id, source.path, source.file_id]);
}

export function rememberWorkspaceHandoffAttempt(scope: string, input: Pick<WorkspaceHandoffAttempt, "request" | "sourcePath" | "cancellable">) {
  const previous = useWorkspaceHandoffAttemptStore.getState()[scope];
  if (previous?.phase === "sending") return false;
  const sourcePath = previous?.request.id === input.request.id ? previous.sourcePath : input.sourcePath;
  useWorkspaceHandoffAttemptStore.setState({ [scope]: { ...input, sourcePath, phase: "sending", finishUnknown: false } });
  return true;
}

export function updateWorkspaceHandoffAttempt(scope: string, id: string, update: Partial<Pick<WorkspaceHandoffAttempt, "phase" | "finishUnknown">>) {
  useWorkspaceHandoffAttemptStore.setState((state) => {
    const attempt = state[scope];
    return attempt?.request.id === id ? { [scope]: { ...attempt, ...update } } : state;
  });
}
