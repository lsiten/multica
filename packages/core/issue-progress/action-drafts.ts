import { createStore } from "zustand/vanilla";
import type { ProgressAction, ProgressEntry } from "../types/issue-progress";

export interface WorkProgressActionDraft {
  opened: ProgressAction | null;
  text: string;
  fields: Record<string, string>;
  receipt: string;
  key: string;
  observed: {
    revision?: ProgressEntry["revision"];
    runId: string;
    missing: string[];
  };
}

export const EMPTY_WORK_PROGRESS_ACTION_DRAFT: WorkProgressActionDraft = {
  opened: null,
  text: "",
  fields: {},
  receipt: "",
  key: "",
  observed: { runId: "", missing: [] },
};

export function createWorkProgressActionDraftStore() {
  return createStore<Record<string, WorkProgressActionDraft>>(() => ({}));
}
