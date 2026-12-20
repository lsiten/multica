import { z } from "zod";
import type { ProjectResource, RuntimeDevice } from "@multica/core/types";
import { pagedReviewRequestSchema } from "@multica/core/types/local-review-pages";
import { isInternalWorkspacePath } from "@multica/core/types/local-review";
import type { WorkspaceFileOperation } from "@multica/core/types/workspace-file-operation";

const directoryRefSchema = z.object({
  local_path: z.string().min(1).max(4096),
  daemon_id: z.string().min(1),
  label: z.string().optional(),
});

export function projectDirectoryReference(resource: ProjectResource) {
  if (resource.resource_type !== "local_directory") return undefined;
  return directoryRefSchema.safeParse(resource.resource_ref).data;
}

export const relativeDirectoryPathSchema = z
  .string()
  .max(4096)
  .refine(
    (path) =>
      path === "" ||
      (!path.includes("\\") &&
        !isInternalWorkspacePath(path) &&
        path.split("/").every((part) => part && ![".", "..", ".git", ".multica"].includes(part))),
  );

export function findProjectDirectoryRuntime(
  source: { readonly workspaceId: string; readonly userId: string; readonly daemonId: string },
  runtimes: readonly RuntimeDevice[],
) {
  let selected: RuntimeDevice | undefined;
  for (const runtime of runtimes) {
    if (
      runtime.workspace_id !== source.workspaceId ||
      runtime.daemon_id !== source.daemonId ||
      runtime.owner_id !== source.userId ||
      runtime.runtime_mode !== "local"
    ) {
      continue;
    }
    // Match the server's projectDirectoryRuntime selection for this daemon.
    if (
      !selected ||
      (runtime.status === "online" && selected.status === "offline") ||
      (runtime.status === selected.status &&
        Date.parse(runtime.last_seen_at ?? "") >
          (selected.last_seen_at ? Date.parse(selected.last_seen_at) : -Infinity))
    ) {
      selected = runtime;
    }
  }
  return selected;
}

export type ProjectDirectorySource = {
  readonly workspaceId: string;
  readonly workspaceSlug: string;
  readonly userId: string;
  readonly projectId: string;
  readonly runtimeId: string;
  readonly rootPath: string;
  readonly chatSessionId?: string;
} & (
  | { readonly resourceId: string; readonly taskId?: never }
  | { readonly resourceId?: never; readonly taskId: string }
);

export function directoryTarget(source: ProjectDirectorySource) {
  return source.taskId !== undefined
    ? { task_id: source.taskId }
    : { project_resource_id: source.resourceId };
}

export function directoryIdentity(source: ProjectDirectorySource) {
  return source.taskId !== undefined ? "task:" + source.taskId : source.resourceId;
}

export type WorkspacePreviewSelection = {
  readonly path: string;
  readonly fileId?: string;
  readonly directoryId?: string;
  readonly size?: number;
};

export type WorkspacePreviewDownloadPin = {
  readonly scope: string;
  readonly epoch: number;
  readonly path: string;
  readonly fileId: string;
  readonly size: number;
  readonly contentRevision: string;
  readonly directoryId?: string;
};

export class WorkspaceDownloadSelectionChangedError extends Error {
  readonly name = "WorkspaceDownloadSelectionChangedError";

  constructor() {
    super("Workspace download selection changed");
  }
}

export function workspacePreviewDownloadScope(source: ProjectDirectorySource) {
  return JSON.stringify([
    source.userId,
    source.workspaceId,
    source.runtimeId,
    source.projectId,
    directoryIdentity(source),
    source.rootPath,
  ]);
}

export function pinWorkspaceFilePreview(
  source: ProjectDirectorySource,
  epoch: number,
  item: {
    readonly path: string;
    readonly file_id?: string;
    readonly directory_id?: string;
    readonly content_revision?: string;
  },
  size: number,
): WorkspacePreviewDownloadPin | undefined {
  if (!item.file_id || !item.content_revision) return undefined;
  return {
    scope: workspacePreviewDownloadScope(source),
    epoch,
    path: item.path,
    fileId: item.file_id,
    contentRevision: item.content_revision,
    directoryId: item.directory_id,
    size,
  };
}

export type GitComparisonSelection =
  { readonly kind: "commit"; readonly sha: string } | { readonly kind: "branch"; readonly target: string };

export type ProjectDirectoryRead =
  | {
      readonly action: "workspace_files";
      readonly relativePath: string;
      readonly offset: number;
      readonly revision?: string;
    }
  | {
      readonly action: "file_content";
      readonly relativePath: string;
      readonly fileId?: string;
      readonly revision?: string;
    }
  | {
      readonly action: "git_history";
      readonly limit?: number;
      readonly offset?: number;
      readonly head?: string;
    }
  | { readonly action: "branches" }
  | { readonly action: "git_manifest"; readonly comparison: GitComparisonSelection; readonly limit: number }
  | {
      readonly action: "git_manifest";
      readonly versionId: string;
      readonly target: string;
      readonly filePath: string;
      readonly limit: number;
    }
  | {
      readonly action: "files";
      readonly versionId: string;
      readonly target: string;
      readonly offset: number;
      readonly limit: number;
    }
  | {
      readonly action: "file";
      readonly versionId: string;
      readonly target: string;
      readonly filePath: string;
      readonly offset: number;
      readonly limit: number;
    }
  | { readonly action: "index"; readonly indexSide: "overview" }
  | {
      readonly action: "index";
      readonly indexSide: "staged" | "unstaged";
      readonly filePath: string;
      readonly indexId: string;
      readonly head: string;
      readonly branch: string;
    }
  | { readonly action: "workspace_trash"; readonly offset: number };

export type ProjectDirectoryRequest =
  | ProjectDirectoryRead
  | {
      readonly action: "file_operation";
      readonly commandId: string;
      readonly operation: WorkspaceFileOperation;
    };

export const directoryPageSize = 100;
export const previewByteLimit = 65_536;
export const gitHistoryPageSize = 50;
export const trashPageSize = 50;

export function projectDirectoryReviewRequest(
  source: ProjectDirectorySource,
  read: ProjectDirectoryRequest,
) {
  const isListing = read.action === "workspace_files";
  const isFilePreview = read.action === "file_content";
  const isOperation = read.action === "file_operation";
  const isTrashList = read.action === "workspace_trash";
  const comparison = "comparison" in read ? read.comparison : undefined;
  return pagedReviewRequestSchema.parse({
    scope:
      isListing || isFilePreview || isOperation || isTrashList
        ? source.taskId
          ? "run"
          : "directory"
        : "checkout",
    workspace_id: source.workspaceId,
    ...directoryTarget(source),
    runtime_id: source.runtimeId,
    path: source.rootPath,
    action: read.action,
    head: "head" in read ? read.head : undefined,
    branch: "branch" in read ? read.branch : undefined,
    index_side: read.action === "index" ? read.indexSide : undefined,
    index_id: "indexId" in read ? read.indexId : undefined,
    target: comparison?.kind === "branch" ? comparison.target : "target" in read ? read.target : undefined,
    git_scope: comparison?.kind,
    commit_sha: comparison?.kind === "commit" ? comparison.sha : undefined,
    git_metadata_only: comparison ? true : undefined,
    version_id: "versionId" in read ? read.versionId : undefined,
    snapshot_id: isListing || isFilePreview ? read.revision : undefined,
    file_path: "filePath" in read ? read.filePath : undefined,
    relative_path: "relativePath" in read ? read.relativePath : undefined,
    file_id: isFilePreview ? read.fileId : undefined,
    recursive: isListing ? false : undefined,
    offset: "offset" in read ? read.offset : 0,
    limit: isListing
      ? directoryPageSize
      : isFilePreview
        ? previewByteLimit
        : isTrashList
          ? trashPageSize
          : isOperation
            ? undefined
            : "limit" in read
              ? (read.limit ?? gitHistoryPageSize)
              : gitHistoryPageSize,
    command_id: isOperation ? read.commandId : undefined,
    file_operation: isOperation ? read.operation : undefined,
  });
}
