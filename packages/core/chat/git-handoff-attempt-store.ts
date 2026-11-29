"use client";

import { create } from "zustand";
import type { WorkspaceGitHandoffRequest } from "../types/workspace-git-handoff";

type StartPhase = "sending" | "confirmed" | "rejected" | "unconfirmed" | "replay_rejected";
type GitHandoffAttempt = {
  readonly request: WorkspaceGitHandoffRequest;
  readonly phase: StartPhase;
};

export const useGitHandoffAttemptStore = create<Readonly<Record<string, GitHandoffAttempt>>>(() => ({}));

export function rememberGitHandoffAttempt(scope: string, request: WorkspaceGitHandoffRequest) {
  if (useGitHandoffAttemptStore.getState()[scope]?.phase === "sending") return false;
  useGitHandoffAttemptStore.setState({ [scope]: { request, phase: "sending" } });
  return true;
}

export function settleGitHandoffAttempt(scope: string, id: string, phase: Exclude<StartPhase, "sending">) {
  useGitHandoffAttemptStore.setState((state) => {
    const attempt = state[scope];
    return attempt?.request.id === id ? { [scope]: { ...attempt, phase } } : state;
  });
}
