import { randomUUID } from "expo-crypto";
import {
  environmentOperationRequestSchema,
  type EnvironmentOperationRequest,
} from "@multica/core/types/environment-operations";
import type { ManagedWorktree } from "@multica/core/types/managed-worktree";
import type { WorktreeArchiveSummary } from "@multica/core/types/worktree-archives";
import type { api } from "@/data/api";

export type PreviewAction = "archive" | "clean_cache" | "cleanup";
export type PreviewRow = Awaited<ReturnType<typeof api.previewEnvironment>>[number];

const newId = () => (randomUUID() + randomUUID()).replaceAll("-", "");

export function environmentRequest(
  workspaceId: string,
  runtimeId: string,
  action: PreviewAction,
  rows: readonly ManagedWorktree[],
  previews: readonly PreviewRow[],
  selected: ReadonlySet<string>,
): EnvironmentOperationRequest {
  const visible = new Set(
    rows
      .filter((row) => row.workspaceId === workspaceId && (!row.runtimeId || row.runtimeId === runtimeId))
      .map((row) => row.environmentId),
  );
  const choices = previews.filter(
    (row) =>
      row.workspaceId === workspaceId &&
      row.runtimeId === runtimeId &&
      selected.has(row.environmentId) &&
      visible.has(row.environmentId) &&
      !row.reason &&
      /^[0-9a-f]{64}$/.test(row.revision) &&
      (action === "clean_cache"
        ? "candidates" in row && row.candidates.length > 0
        : action === "archive"
          ? "archiveId" in row
          : "removedBytes" in row && !("candidates" in row)),
  );
  const distinct = new Set(choices.map((row) => row.environmentId));
  if (!selected.size || choices.length !== selected.size || distinct.size !== choices.length)
    throw new Error("Preview changed");
  return environmentOperationRequestSchema.parse({
    id: newId(),
    action,
    selections: choices.map((row) => ({ environment_id: row.environmentId, revision: row.revision })),
  });
}

export function restoreRequest(workspaceId: string, runtimeId: string, archive: WorktreeArchiveSummary) {
  if (archive.workspaceId !== workspaceId || archive.runtimeId !== runtimeId || archive.restoreReason)
    throw new Error("Archive unavailable");
  return environmentOperationRequestSchema.parse({
    id: newId(),
    action: "restore",
    archive_id: archive.archiveId,
    selections: [],
  });
}

export const maxEnvironmentSelection = 1000;
