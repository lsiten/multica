import { pagedReviewRequestSchema, type PagedReviewInput } from "@multica/core/types/local-review-pages";
import { isInternalWorkspacePath } from "@multica/core/types/local-review";
import { requestReviewPage } from "../../platform/local-review-pages";
import { readDesktopReviewPage } from "../../platform/local-review-ipc";
import { readWarmWorkspaceDirectory } from "../../platform/workspace-review-metadata";
import { workspaceReviewRelativePathSchema } from "../../platform/workspace-review-peer-channel";
import { connectWorkspaceReviewDirectory, type WorkspaceReviewPeerScope } from "../../platform/workspace-review-peers";

// Directory pages may wait behind local review work or slow filesystem metadata.
// Keep this just above the API client's per-request deadline so its error surfaces.
export const WORKSPACE_DIRECTORY_READ_TIMEOUT_MS = 60_000;

// A read is one page of immediate children, independent of directory size.
export async function readWorkspaceDirectory(input: PagedReviewInput, relativePath: string, signal: AbortSignal, offset = 0, revision?: string) {
  const page = await requestReviewPage({ ...input, action: "workspace_files", recursive: false, relative_path: relativePath, limit: 100, offset, snapshot_id: revision }, signal);
  if (!("entries" in page)) throw new TypeError("Workspace file list response expected");
  if (page.truncated) throw new Error("Update the server and daemon to browse this directory completely");
  if (page.has_more && (page.next_offset === undefined || page.next_offset <= offset)) throw new Error("Directory page did not advance");
  return page;
}

export type WorkspaceDirectoryPosition = { readonly offset: number; readonly cursor?: string; readonly revision?: string };
type RelayedDirectoryPage = Awaited<ReturnType<typeof readWorkspaceDirectory>>;
export type WorkspaceDirectoryEntry = RelayedDirectoryPage["entries"][number] & { readonly metadataOnly?: true };
export type WorkspaceRootPage = Omit<RelayedDirectoryPage, "entries"> & {
  readonly entries: readonly WorkspaceDirectoryEntry[];
  readonly nextCursor?: string;
};

type DirectoryRead = WorkspaceDirectoryPosition & {
  readonly path: string;
  readonly peer?: WorkspaceReviewPeerScope;
  readonly preferLocal?: boolean;
};

async function readDirectWorkspaceDirectory(input: PagedReviewInput, request: DirectoryRead, signal: AbortSignal): Promise<{
  readonly entries: readonly WorkspaceDirectoryEntry[];
  readonly next?: WorkspaceDirectoryPosition;
  readonly revision?: string;
} | null> {
  const { path, offset, cursor, revision, peer, preferLocal } = request;
  if (preferLocal && input.task_id && !input.project_resource_id) {
    const selected = path === "." ? "" : path;
    if (workspaceReviewRelativePathSchema.safeParse(selected).success) {
      const localRequest = pagedReviewRequestSchema.parse({
        ...input, scope: "run", action: "workspace_files", recursive: false, relative_path: path,
        offset, limit: 100, snapshot_id: revision,
      });
      const local = await readDesktopReviewPage(localRequest, signal).catch(() => {
        signal.throwIfAborted();
        return null;
      });
      const prefix = selected ? `${selected}/` : "";
      if (local && "entries" in local && local.recursive === false && !local.truncated && local.listing_revision &&
          (!revision || revision === local.listing_revision) && local.next_offset !== undefined &&
          local.next_offset >= offset + local.entries.length && (!local.has_more || local.next_offset > offset) &&
          local.entries.every(({ path: entry }) =>
            workspaceReviewRelativePathSchema.safeParse(entry).success && entry.startsWith(prefix) &&
            entry.length > prefix.length && !entry.slice(prefix.length).includes("/"))) {
        return {
          entries: local.entries.map(({ path, directory, size, modified_at_ms }) => ({
            path, directory, size, ...(modified_at_ms === undefined ? {} : { modified_at_ms }), metadataOnly: true,
          })),
          next: local.has_more ? { offset: local.next_offset, revision: local.listing_revision } : undefined,
          revision: local.listing_revision,
        };
      }
    }
  }
  if (peer && (offset === 0 || cursor || revision)) {
    const page = await readWarmWorkspaceDirectory(peer, { path: path === "." ? "" : path, cursor, offset, revision, limit: 100 }, signal);
    signal.throwIfAborted();
    if (page && (!revision || revision === page.listing_revision) &&
        page.next_offset >= offset + page.entries.length && (!page.has_more || page.next_offset > offset)) {
      return {
        entries: page.entries.map((entry) => ({ ...entry, metadataOnly: true })),
        next: page.has_more ? { offset: page.next_offset, cursor: page.next_cursor, revision: page.listing_revision } : undefined,
        revision: page.listing_revision,
      };
    }
  }
  return null;
}

export async function readWorkspaceRootDirectory(input: PagedReviewInput, request: Omit<DirectoryRead, "path"> & {
  readonly authority?: WorkspaceRootPage;
}, signal: AbortSignal): Promise<WorkspaceRootPage> {
  const { offset, revision } = request;
  let { authority } = request;
  if (!authority && request.peer && offset === 0) {
    const grant = await connectWorkspaceReviewDirectory(request.peer, signal);
    if (grant) authority = {
      path: input.path, entries: [], recursive: false, truncated: false,
      directory_id: grant.directory_id, file_operations_supported: grant.file_operations_supported,
      file_operation_identity_supported: grant.file_operations_supported,
    };
  }
  if (authority?.recursive === false && authority.directory_id) {
    const direct = await readDirectWorkspaceDirectory(input, { ...request, path: "." }, signal);
    if (direct?.revision) return {
      ...authority,
      entries: direct.entries,
      next_offset: direct.next?.offset,
      has_more: !!direct.next,
      listing_revision: direct.revision,
      nextCursor: direct.next?.cursor,
    };
  }
  const page = await readWorkspaceDirectory(input, ".", signal, offset, revision);
  if (revision && page.listing_revision !== revision) throw new Error("Directory changed. Refresh to continue.");
  return page;
}

export async function readWorkspaceChildDirectory(input: PagedReviewInput, request: DirectoryRead, signal: AbortSignal) {
  const direct = await readDirectWorkspaceDirectory(input, request, signal);
  if (direct) return { ...direct, recursive: false, directoryId: undefined };
  const page = await readWorkspaceDirectory(input, request.path, signal, request.offset, request.revision);
  return {
    entries: page.entries,
    next: page.has_more && page.next_offset !== undefined ? { offset: page.next_offset, revision: page.listing_revision } : undefined,
    revision: page.listing_revision,
    recursive: page.recursive,
    directoryId: page.directory_id,
  };
}

export interface DirectorySearchCursor extends WorkspaceDirectoryPosition {
  readonly path: string;
  readonly next?: DirectorySearchCursor;
}

// A persistent work list shares its tail between pages instead of copying a
// potentially large queue into every cached page. Each step reads just one page.
export async function readWorkspaceSearchPage(input: PagedReviewInput, term: string, cursor: DirectorySearchCursor, signal: AbortSignal, peer?: WorkspaceReviewPeerScope, preferLocal?: boolean) {
  const page = await readWorkspaceChildDirectory(input, { ...cursor, peer, preferLocal }, signal);
  let next = cursor.next;
  if (page.next) next = { path: cursor.path, ...page.next, next };
  if (page.recursive === false) {
    for (const entry of page.entries) {
      if (entry.directory && !isInternalWorkspacePath(entry.path)) next = { path: entry.path, offset: 0, next };
    }
  }
  return { entries: page.entries.filter((entry) => !isInternalWorkspacePath(entry.path) && entry.path.toLowerCase().includes(term)), next, directoryId: page.directoryId };
}
