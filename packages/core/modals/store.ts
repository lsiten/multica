"use client";

import { create } from "zustand";
import { getCurrentWsId } from "../platform/workspace-storage";

type ModalType =
  | "create-issue"
  | "quick-create-issue"
  | "create-project"
  | "create-squad"
  | "export-squad"
  | "import-squad"
  | "feedback"
  | "issue-set-parent"
  | "issue-mark-duplicate"
  | "issue-add-child"
  | "issue-add-blocker"
  | "issue-add-blocking"
  | "project-add-issue"
  | "project-rename"
  | "issue-rename"
  | "issue-delete-confirm"
  | "issue-run-confirm"
  | "inbox-snooze"
  | "issue-workflow-handoff"
  | "keyboard-shortcuts"
  | "theme-store"
  | null;

interface ModalStore {
  modal: ModalType;
  data: Record<string, unknown> | null;
  /** Workspace that owned the modal when it was opened. */
  workspaceId: string | null;
  open: (modal: NonNullable<ModalType>, data?: Record<string, unknown> | null) => void;
  close: () => void;
}

export const useModalStore = create<ModalStore>((set) => ({
  modal: null,
  data: null,
  workspaceId: null,
  open: (modal, data = null) => set({ modal, data, workspaceId: getCurrentWsId() }),
  close: () => set({ modal: null, data: null, workspaceId: null }),
}));
