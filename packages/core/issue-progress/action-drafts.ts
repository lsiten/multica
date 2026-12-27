import { createStore } from "zustand/vanilla";

export interface WorkProgressActionDraft {
  opened: {
    kind: string;
    scope: string;
    missing: string[];
  } | null;
  text: string;
  fields: Record<string, string>;
  receipt: string;
  key: string;
}

export const EMPTY_WORK_PROGRESS_ACTION_DRAFT: WorkProgressActionDraft = {
  opened: null,
  text: "",
  fields: {},
  receipt: "",
  key: "",
};

export function createWorkProgressActionDraftStore() {
  return createStore<Record<string, WorkProgressActionDraft>>(() => ({}));
}
