"use client";

import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { z } from "zod";
import { defaultStorage } from "../platform/storage";
import { registerDraftCleanup } from "../drafts/cleanup-registry";
import { createSafeId } from "../utils";
import { workspaceFileOperationSchema, type WorkspaceFileOperation } from "../types/workspace-file-operation";

const ContextBase = z.object({
  workspace_id: z.string().min(1), runtime_id: z.string().min(1), path: z.string().min(1),
});
const ContextSchema = z.union([
  ContextBase.extend({ task_id: z.string().min(1), project_resource_id: z.undefined().optional(), scope: z.undefined().optional() }),
  ContextBase.extend({ project_resource_id: z.string().min(1), task_id: z.undefined().optional(), scope: z.literal("directory") }),
]);
const PendingSchema = z.object({ context: ContextSchema, commandId: z.string().min(1).max(128), operation: workspaceFileOperationSchema });
const PersistedSchema = z.object({ pending: z.record(z.string(), z.unknown()) });
export type WorkspaceFileOperationContext = Readonly<z.infer<typeof ContextSchema>>;
export type PendingWorkspaceFileOperation = Readonly<z.infer<typeof PendingSchema>>;

export function workspaceFileOperationScope(context: WorkspaceFileOperationContext): string {
  // Preserve the task key used by installed clients. Project resources that
  // point at the same path still own separate pending commands.
  const locator = context.scope === "directory"
    ? [context.scope, context.project_resource_id]
    : [context.task_id];
  return JSON.stringify([context.workspace_id, context.runtime_id, ...locator, context.path]);
}

export function findPendingWorkspaceFileOperation(
  pending: Readonly<Record<string, PendingWorkspaceFileOperation>>,
  context: WorkspaceFileOperationContext,
): PendingWorkspaceFileOperation | undefined {
  const exact = pending[workspaceFileOperationScope(context)];
  if (exact || context.scope !== "directory") return exact;
  // Runtime aliases share the registered folder. Keep the original command
  // and storage key so receipt lookup still uses the original binding.
  return Object.values(pending).find(({ context: original }) => original.scope === "directory" &&
    original.workspace_id === context.workspace_id && original.project_resource_id === context.project_resource_id &&
    original.path === context.path);
}

interface WorkspaceFileOperationState {
  readonly pending: Readonly<Record<string, PendingWorkspaceFileOperation>>;
  readonly prepare: (context: WorkspaceFileOperationContext, operation: WorkspaceFileOperation) => PendingWorkspaceFileOperation;
  readonly settle: (scope: string, commandId: string) => void;
}

// A lost HTTP response must retry the original command and payload, including
// after a reload. Only a matching receipt or an explicit no-effect refusal ends it.
export const useWorkspaceFileOperationStore = create<WorkspaceFileOperationState>()(persist(
  (set, get) => ({
    pending: {},
    prepare: (context, operation) => {
      const scope = workspaceFileOperationScope(context);
      const existing = findPendingWorkspaceFileOperation(get().pending, context);
      if (existing) return existing;
      const pending = { context, operation, commandId: createSafeId() };
      set((state) => ({ pending: { ...state.pending, [scope]: pending } }));
      return pending;
    },
    settle: (scope, commandId) => set((state) => {
      if (state.pending[scope]?.commandId !== commandId) return state;
      const pending = { ...state.pending };
      delete pending[scope];
      return { pending };
    }),
  }),
  {
    name: "multica_workspace_file_creations",
    storage: createJSONStorage(() => defaultStorage),
    partialize: (state) => ({ pending: state.pending }),
    merge: (persisted, current) => {
      const parsed = PersistedSchema.safeParse(persisted);
      if (!parsed.success) return current;
      const pending = Object.fromEntries(Object.entries(parsed.data.pending).flatMap(([scope, value]) => {
        const entry = PendingSchema.safeParse(value);
        if (!entry.success) return [];
        const expected = workspaceFileOperationScope(entry.data.context);
        const legacyTask = entry.data.context.scope !== "directory"
          && scope === JSON.stringify([entry.data.context.workspace_id, entry.data.context.path]);
        return scope === expected || legacyTask ? [[expected, entry.data]] : [];
      }));
      return { ...current, pending };
    },
  },
));

registerDraftCleanup({
  storageKey: "multica_workspace_file_creations", workspaceScoped: false,
  resetInMemory: () => useWorkspaceFileOperationStore.setState({ pending: {} }),
});
