import { parsePreviewRange, WORKSPACE_REVIEW_PREVIEW_PEER_WAIT_MS } from "@multica/core/api/workspace-review-preview";
import { getApi } from "@multica/core/api";
import { assertWorkspaceReviewGitHistoryCurrent, readWorkspacePeerBranches, readWorkspacePeerRepositories } from "@multica/core/api/workspace-review-git";
import { assertWorkspaceReviewDirectoryCurrent, WORKSPACE_REVIEW_INITIAL_DIRECTORY_WAIT_MS, WORKSPACE_REVIEW_INITIAL_GIT_WAIT_MS, WorkspaceReviewReadAttempt, workspaceReviewDirectoryPositionSchema, workspaceReviewHistoryOffsetSchema } from "@multica/core/api/workspace-review-peer";
import { WorkspaceItemContractError, workspaceItemRequestSchema, type WorkspaceItem } from "@multica/core/api/workspace-item";
import { gitHistorySchema, pagedReviewRequestSchema, workspaceFileContentSchema, workspaceFileListSchema, type PagedReviewRequest, type PagedReviewResponse } from "@multica/core/types/local-review-pages";
import { z } from "zod";
import { WORKSPACE_REVIEW_PREVIEW_LIMIT, workspaceReviewCursorSchema, workspaceReviewRelativePathSchema } from "./workspace-review-peer-channel";
import { connectWorkspaceReviewPeer, reuseWorkspaceReviewPeer, rememberWorkspaceReviewCursor, warmWorkspaceReviewPeer, type WorkspaceReviewPeerScope } from "./workspace-review-peers";
import { readDesktopReviewPage } from "./local-review-ipc";

const pagination = { has_more: z.boolean(), next_cursor: workspaceReviewCursorSchema.optional() };
const historyPageSchema = gitHistorySchema.extend({
  head: gitHistorySchema.shape.head.unwrap(),
  ...pagination,
});
const directoryPageSchema = z.object({
  path: workspaceReviewRelativePathSchema,
  entries: z.array(workspaceFileListSchema.shape.entries.element.omit({ file_id: true })
    .extend({ path: workspaceReviewRelativePathSchema.min(1) })).max(100),
  next_offset: z.number().int().nonnegative(),
  listing_revision: workspaceFileListSchema.shape.listing_revision,
  ...pagination,
});
const checkoutPeerActions = new Set(["git_history", "repositories", "branches", "git_manifest", "files", "file", "context", "index"]);

export type WorkspaceReviewDirectoryPage = z.infer<typeof directoryPageSchema>;

type DirectoryRead = {
  readonly path: string;
  readonly cursor?: string;
  readonly limit?: number;
  readonly offset?: number;
  readonly revision?: string;
};

export async function readWarmWorkspaceDirectory(scope: WorkspaceReviewPeerScope, request: DirectoryRead, signal?: AbortSignal): Promise<WorkspaceReviewDirectoryPage | null> {
  signal?.throwIfAborted();
  const requestedPosition = workspaceReviewDirectoryPositionSchema.safeParse({
    directory_offset: request.offset, listing_revision: request.revision,
  }).data;
  const peer = warmWorkspaceReviewPeer(scope) ??
    (requestedPosition ? await connectWorkspaceReviewPeer(scope, signal) : undefined);
  if (!peer) return null;
  const attempt = new WorkspaceReviewReadAttempt(peer, () => connectWorkspaceReviewPeer(scope, signal, WORKSPACE_REVIEW_INITIAL_DIRECTORY_WAIT_MS));
  return await attempt.read(async (peer) => {
    const position = peer.supportsDirectoryPositions ? requestedPosition : undefined;
    const cursor = position ? undefined : request.cursor;
    const previous = cursor ? peer.directoryCursors.get(cursor) : undefined;
    if (cursor && previous?.path !== request.path) return null;
    const offset = position?.directory_offset ?? previous?.offset ?? 0;
    if (request.offset !== undefined && request.offset !== offset) return null;
    const raw = await peer.read({ path: request.path, cursor, ...position, limit: request.limit, op: "directories.list" }, signal);
    if (raw === undefined) return undefined;
    signal?.throwIfAborted();
    if (offset > 0) assertWorkspaceReviewDirectoryCurrent(raw);
    const result = directoryPageSchema.safeParse(raw);
    if (!result.success) return null;
    const page = result.data;
    const prefix = request.path ? `${request.path}/` : "";
    if (page.path !== request.path || (position && page.listing_revision !== position.listing_revision) ||
        page.entries.length > (request.limit || 40) || page.next_offset - offset < page.entries.length ||
        page.has_more !== !!page.next_cursor || (page.has_more && page.next_offset <= offset) || new Set(page.entries.map(({ path }) => path)).size !== page.entries.length || page.entries.some(({ path }) =>
          !path.startsWith(prefix) || path.length === prefix.length || path.slice(prefix.length).includes("/"))) return null;
    if (page.next_cursor) rememberWorkspaceReviewCursor(peer.directoryCursors, page.next_cursor, { path: request.path, offset: page.next_offset });
    return page;
  }) ?? null;
}

type FilePreviewSelection = {
  readonly workspaceId: string;
  readonly runtimeId: string;
  readonly taskId?: string;
  readonly projectResourceId?: string;
  readonly root: string;
  readonly path: string;
  readonly fileId?: string;
  readonly directoryId?: string;
  readonly preferLocal?: boolean;
  readonly waitForPeer?: boolean;
  readonly previewRange?: { readonly through: number; readonly byteBudget: number };
  readonly previewWindow?: { readonly revision: string; readonly byteOffset: number };
};

export async function readWarmWorkspaceFilePreview(
  selection: FilePreviewSelection,
  signal: AbortSignal,
  readCached?: (identity: WorkspaceItem) => z.infer<typeof workspaceFileContentSchema> | undefined,
) {
  signal.throwIfAborted();
  const { workspaceId, runtimeId, taskId, projectResourceId, root, path, fileId, directoryId } = selection;
  const source = projectResourceId ? { project_resource_id: projectResourceId }
    : taskId ? { task_id: taskId } : null;
  if (!source || !workspaceReviewRelativePathSchema.safeParse(path).success) return null;
  const input = workspaceItemRequestSchema.safeParse({
    runtime_id: runtimeId, task_id: taskId, project_resource_id: projectResourceId, path: root, relative_path: path,
  });
  if (!input.success) return null;
  const target = { ...source, runtime_id: runtimeId, path: root, scope: "checkout" as const };
  const scope = { workspaceId, target };
  const desktop = selection.preferLocal && !selection.previewWindow && !!taskId && !projectResourceId;
  const waitForPeer = !desktop && selection.waitForPeer && typeof RTCPeerConnection !== "undefined";
  const warmPeer = desktop ? undefined : waitForPeer ? warmWorkspaceReviewPeer(scope) : reuseWorkspaceReviewPeer(scope);
  if (!desktop && !warmPeer && !waitForPeer) return null;
  const client = getApi();
  const binding = client.bindWorkspaceReviewPeerSession();
  const active = AbortSignal.any([signal, binding.signal]);
  const checkSession = () => {
    active.throwIfAborted();
    if (!binding.isCurrent()) throw new DOMException("The workspace preview belongs to a previous session", "AbortError");
  };
  let identity: Awaited<ReturnType<typeof client.resolveWorkspaceItem>>;
  try {
    identity = await client.resolveWorkspaceItem(workspaceId, input.data, active);
  } catch (error) {
    checkSession();
    if (!(error instanceof Error) || error.name === "AbortError") throw error;
    return null;
  }
  checkSession();
  if (identity.directory || identity.path !== path ||
    (fileId && identity.file_id !== fileId) || (directoryId && identity.directory_id !== directoryId)) {
    throw new WorkspaceItemContractError();
  }
  const fallback = { kind: "identity", fileId: identity.file_id, revision: identity.content_revision } as const;
  if (selection.previewWindow && identity.content_revision !== selection.previewWindow.revision) return null;
  if (!identity.content_revision) return fallback;

  const cached = readCached?.(identity);
  if (cached && !cached.file_identity_ambiguous && cached.file_id === identity.file_id &&
      cached.directory_id === identity.directory_id && cached.path === identity.path &&
      cached.content_revision === identity.content_revision && cached.content.offset === 0 &&
      (identity.size === undefined || cached.content.size === identity.size)) {
    return { kind: "preview", page: { ...cached, directory_revision: identity.directory_revision } } as const;
  }

  const peer = warmPeer?.ready ? warmPeer
    : waitForPeer ? await connectWorkspaceReviewPeer(scope, active, WORKSPACE_REVIEW_PREVIEW_PEER_WAIT_MS) : undefined;
  const attempt = new WorkspaceReviewReadAttempt(peer, () => connectWorkspaceReviewPeer(scope, active, WORKSPACE_REVIEW_PREVIEW_PEER_WAIT_MS));
  const revision = identity.content_revision;
  let preview: unknown;
  const initialOffset = selection.previewWindow?.byteOffset ?? 0;
  if (desktop) {
    const request = pagedReviewRequestSchema.parse({
      workspace_id: workspaceId, runtime_id: runtimeId, task_id: taskId, path: root,
      action: "file_content", relative_path: path, snapshot_id: identity.content_revision,
      limit: WORKSPACE_REVIEW_PREVIEW_LIMIT, scope: "run",
    });
    const local = await readDesktopReviewPage(request, active).catch(() => {
      checkSession();
      return null;
    });
    if (local && "content_revision" in local) preview = { path: local.path, content_revision: local.content_revision, content: local.content };
  } else {
    preview = await attempt.read((peer) => peer.read({
      op: "file.preview", path, limit: WORKSPACE_REVIEW_PREVIEW_LIMIT, content_revision: revision,
      ...(initialOffset > 0 ? { preview_offset: initialOffset } : {}),
    }, active));
  }
  checkSession();
  const initial = parsePreviewRange(preview, { path, revision: identity.content_revision, size: identity.size, offset: initialOffset, limit: WORKSPACE_REVIEW_PREVIEW_LIMIT });
  if (!initial) return fallback;
  let content = initial;
  const { previewRange } = selection;
  if (peer && previewRange) {
    while (content.has_more && content.text.length < previewRange.through && content.next_offset < previewRange.byteBudget) {
      const offset = content.next_offset;
      const limit = Math.min(WORKSPACE_REVIEW_PREVIEW_LIMIT, previewRange.byteBudget - offset);
      const next = await attempt.read((peer) => peer.read({ op: "file.preview", path, limit, content_revision: revision, preview_offset: offset }, active));
      checkSession();
      const range = parsePreviewRange(next, { path, revision: identity.content_revision, size: content.size, offset, limit });
      if (!range || range.next_offset === offset) return fallback;
      content = { ...content, text: content.text + range.text, next_offset: range.next_offset, has_more: range.has_more };
    }
  }
  return { kind: "preview", page: { path, content, content_revision: identity.content_revision, file_id: identity.file_id, directory_id: identity.directory_id, directory_revision: identity.directory_revision } } as const;
}

export async function readWarmGitReviewPage(request: PagedReviewRequest, signal?: AbortSignal, waitForPeer = false): Promise<PagedReviewResponse | null> {
  if (request.scope !== "checkout" || !request.runtime_id || !checkoutPeerActions.has(request.action)) return null;
  const source = request.task_id ? { task_id: request.task_id } : request.project_resource_id ? { project_resource_id: request.project_resource_id } : null;
  if (!source) return null;
  const scope = {
    workspaceId: request.workspace_id,
    target: { ...source, runtime_id: request.runtime_id, scope: "checkout", path: request.path },
  } satisfies WorkspaceReviewPeerScope;
  const requestedHistoryOffset = request.action === "git_history" && historyPageSchema.shape.head.safeParse(request.head).success
    ? workspaceReviewHistoryOffsetSchema.safeParse(request.offset).data : undefined;
  const peer = warmWorkspaceReviewPeer(scope) ??
    (requestedHistoryOffset || waitForPeer
      ? await connectWorkspaceReviewPeer(scope, signal, requestedHistoryOffset ? undefined : WORKSPACE_REVIEW_INITIAL_GIT_WAIT_MS)
      : undefined);
  if (!peer) return null;
  const attempt = new WorkspaceReviewReadAttempt(peer, () => connectWorkspaceReviewPeer(scope, signal, WORKSPACE_REVIEW_INITIAL_GIT_WAIT_MS));

  if (request.action === "branches") {
    return await attempt.read((peer) => readWorkspacePeerBranches((wire) => peer.read(wire, signal))) ?? null;
  }
  if (request.action !== "git_history" && request.action !== "repositories") {
    return await attempt.read((peer) => peer.git.read(request, (wire) => peer.read(wire, signal))) ?? null;
  }

  if (request.action === "git_history") {
    return await attempt.read(async (peer) => {
      const continuation = request.offset && request.head ? peer.historyCursors.get(`${request.head}:${request.offset}`) : undefined;
      const historyOffset = !continuation && peer.supportsHistoryPositions ? requestedHistoryOffset : undefined;
      if (request.offset && !continuation && !historyOffset) return null;
      const ref = continuation ? continuation.ref : request.head;
      const raw = await peer.read({
        op: "git.history", limit: request.limit, ref, cursor: continuation?.cursor, history_offset: historyOffset,
      }, signal);
      if (raw === undefined) return undefined;
      signal?.throwIfAborted();
      if (request.offset > 0) assertWorkspaceReviewGitHistoryCurrent(raw);
      const result = historyPageSchema.safeParse(raw);
      if (!result.success) return null;
      const { next_cursor: cursor, ...page } = result.data;
      if ((request.head && page.head !== request.head) || page.next_offset !== request.offset + page.commits.length ||
          page.commits.length > request.limit || page.has_more !== !!cursor || (page.has_more && !page.commits.length)) return null;
      // The runtime binds cursors to the original wire ref. An unanchored
      // sequence is usable only while every response matches the caller's head.
      if (cursor) rememberWorkspaceReviewCursor(peer.historyCursors, `${page.head}:${page.next_offset}`, { cursor, ref });
      return page;
    }) ?? null;
  }

  const root = request.path;
  const windows = /^[A-Za-z]:\\/.test(root) && !root.includes("/");
  const separator = windows ? "\\" : "/";
  const relativeRoot = windows ? root.slice(3) : root.slice(1);
  // Keep legacy path formatting exact for unambiguous absolute roots.
  if ((!windows && (!root.startsWith("/") || root.includes("\\"))) ||
      (relativeRoot && relativeRoot.split(separator).some((part) => part === "" || part === "." || part === ".."))) return null;
  const repositories = await attempt.read((peer) => readWorkspacePeerRepositories((wire) => peer.read(wire, signal)));
  if (!repositories) return null;
  return { repositories: repositories.map((path) => {
    if (!path) return root;
    const prefix = root.endsWith(separator) ? root : `${root}${separator}`;
    return prefix + (windows ? path.replaceAll("/", "\\") : path);
  }) };
}
