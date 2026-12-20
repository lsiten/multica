import {directoryTarget} from "@/data/project-directory";
import { z } from "zod";
import { WORKSPACE_ITEM_CAPABILITY, WORKSPACE_REVIEW_PEER_CAPABILITY, WORKSPACE_REVIEW_PREVIEW_CAPABILITY, WORKSPACE_REVIEW_PREVIEW_RANGES_CAPABILITY } from "@multica/core/api/workspace-item";
import { parsePreviewRange, WORKSPACE_REVIEW_PREVIEW_PEER_WAIT_MS } from "@multica/core/api/workspace-review-preview";
import { assertWorkspaceReviewGitHistoryCurrent, readWorkspacePeerBranches } from "@multica/core/api/workspace-review-git";
import { assertWorkspaceReviewDirectoryCurrent, WORKSPACE_REVIEW_INITIAL_DIRECTORY_WAIT_MS, WORKSPACE_REVIEW_INITIAL_GIT_WAIT_MS, WorkspaceReviewReadAttempt, workspaceReviewDirectoryPositionSchema, workspaceReviewHistoryOffsetSchema } from "@multica/core/api/workspace-review-peer";
import {
  gitHistorySchema, workspaceFileContentSchema, workspaceFileListSchema,
} from "@multica/core/types/local-review-pages";
import type { RuntimeDevice } from "@multica/core/types";
import { api } from "@/data/api";
import { pinWorkspaceFilePreview, previewByteLimit, workspacePreviewDownloadScope, type ProjectDirectorySource, type WorkspacePreviewDownloadPin, type WorkspacePreviewSelection } from "@/data/project-directory";
import { currentSessionEpoch, sessionEpochChanged } from "@/data/session-epoch";
import { canUseNativePeerConnection } from "./native-workspace-rtc";
import {
  assertWorkspaceReadActive, workspacePeerCursorSchema, workspacePeerPathSchema, workspacePeerPreviewLimit,
} from "./workspace-review-channel";
import { connectWorkspaceReviewPeer, workspaceReviewPeer } from "./workspace-review-peers";

const pagination = { has_more: z.boolean(), next_cursor: workspacePeerCursorSchema.optional() };
const directoryPageSchema = z.object({
  path: workspacePeerPathSchema,
  entries: z.array(workspaceFileListSchema.shape.entries.element.omit({ file_id: true })
    .extend({ path: workspacePeerPathSchema.min(1) })).max(100),
  next_offset: z.int().nonnegative(),
  listing_revision: workspaceFileListSchema.shape.listing_revision,
  ...pagination,
});
const historySchema = gitHistorySchema.extend({ ...pagination, head: gitHistorySchema.shape.head.unwrap() });
export type CachedWorkspacePreview = {
  readonly content: z.infer<typeof workspaceFileContentSchema.shape.content>;
  readonly downloadPin: WorkspacePreviewDownloadPin;
};

export function resolveProjectWorkspaceItem(
  source: ProjectDirectorySource,
  path: string,
  signal: AbortSignal,
) {
  return api.resolveWorkspaceItem(source.workspaceId, {
    runtime_id: source.runtimeId, ...directoryTarget(source), path: source.rootPath, relative_path: path,
  }, signal);
}

export async function readPeerDirectory(
  source: ProjectDirectorySource,
  page: { readonly path: string; readonly offset: number; readonly limit: number; readonly revision?: string; readonly authoritative: boolean; readonly runtime?: RuntimeDevice },
  signal: AbortSignal,
) {
  assertWorkspaceReadActive(signal);
  const capabilities = page.runtime?.metadata.capabilities;
  if (page.runtime && (!Array.isArray(capabilities) || !capabilities.includes(WORKSPACE_ITEM_CAPABILITY))) return null;
  const { path, offset, limit } = page;
  const requestedPosition = workspaceReviewDirectoryPositionSchema.safeParse({
    directory_offset: offset, listing_revision: page.revision,
  }).data;
  const initial = page.authoritative && !!page.runtime && offset === 0;
  const peer = (requestedPosition && !page.authoritative) || initial
    ? await connectWorkspaceReviewPeer(source, {
      runtime: page.runtime, signal, waitMs: initial ? WORKSPACE_REVIEW_INITIAL_DIRECTORY_WAIT_MS : undefined,
      requireDirectoryAuthority: initial,
    })
    : workspaceReviewPeer(source, page.runtime);
  if (!peer) return null;
  const attempt = new WorkspaceReviewReadAttempt(peer, () => connectWorkspaceReviewPeer(source, {
    runtime: page.runtime, signal, requireDirectoryAuthority: page.authoritative, waitMs: WORKSPACE_REVIEW_INITIAL_DIRECTORY_WAIT_MS,
  }));
  return await attempt.read(async (peer) => {
    if (page.authoritative && !peer.directoryAuthority) return null;
    const position = peer.supportsDirectoryPositions ? requestedPosition : undefined;
    const cursor = offset && !position ? peer.directoryCursors.get(JSON.stringify([path, offset])) : undefined;
    if (offset && !cursor && !position) return null;
    const raw = await peer.read({ op: "directories.list", path, cursor, ...position, limit }, signal);
    assertWorkspaceReadActive(signal);
    if (raw === undefined) return undefined;
    if (offset > 0) assertWorkspaceReviewDirectoryCurrent(raw);
    const parsed = directoryPageSchema.safeParse(raw);
    if (!parsed.success) return null;
    const reply = parsed.data;
    const prefix = path ? `${path}/` : "";
    if (reply.path !== path || (position && reply.listing_revision !== position.listing_revision) ||
      reply.entries.length > limit || reply.has_more !== !!reply.next_cursor ||
      reply.next_offset - offset < reply.entries.length || (reply.has_more && reply.next_offset <= offset) ||
      new Set(reply.entries.map((entry) => entry.path)).size !== reply.entries.length ||
      reply.entries.some((entry) => !entry.path.startsWith(prefix) || entry.path.slice(prefix.length).includes("/"))) return null;

    if (reply.next_cursor) {
      if (peer.directoryCursors.size >= 32) {
        const oldest = peer.directoryCursors.keys().next();
        if (!oldest.done) peer.directoryCursors.delete(oldest.value);
      }
      peer.directoryCursors.set(JSON.stringify([path, reply.next_offset]), reply.next_cursor);
    }
    return { ...reply, directoryAuthority: peer.directoryAuthority };
  }) ?? null;
}

export async function readPeerPreview(
  source: ProjectDirectorySource,
  selection: WorkspacePreviewSelection & { readonly runtime?: RuntimeDevice },
  signal: AbortSignal,
  readCached: () => CachedWorkspacePreview | undefined,
) {
  assertWorkspaceReadActive(signal);
  const caps = selection.runtime?.metadata.capabilities;
  if (selection.runtime && (!Array.isArray(caps) || !caps.includes(WORKSPACE_REVIEW_PREVIEW_CAPABILITY) ||
      !caps.includes(WORKSPACE_ITEM_CAPABILITY))) return null;
  if (!workspacePeerPathSchema.min(1).safeParse(selection.path).success) return null;
  const warmPeer = workspaceReviewPeer(source, selection.runtime);
  const waitForPeer = Array.isArray(caps) && caps.includes(WORKSPACE_REVIEW_PEER_CAPABILITY) && canUseNativePeerConnection();
  if (!warmPeer && !waitForPeer) return null;
  const epoch = currentSessionEpoch();
  let item;
  try {
    item = await resolveProjectWorkspaceItem(source, selection.path, signal);
  } catch {
    assertWorkspaceReadActive(signal);
    if (sessionEpochChanged(epoch)) throw new DOMException("The workspace review session changed", "AbortError");
    return null;
  }
  assertWorkspaceReadActive(signal);
  if (sessionEpochChanged(epoch)) throw new DOMException("The workspace review session changed", "AbortError");
  if (item.directory || item.path !== selection.path ||
    (selection.fileId && item.file_id !== selection.fileId) ||
    (selection.directoryId && item.directory_id !== selection.directoryId) ||
    (selection.size !== undefined && item.size !== undefined && item.size !== selection.size)) return { kind: "unavailable" } as const;

  const fallback = { kind: "identity", fileId: item.file_id, revision: item.content_revision } as const;
  if (!item.content_revision) return fallback;
  const cached = readCached();
  const pin = cached?.downloadPin;
  if (cached && pin?.epoch === epoch && pin.scope === workspacePreviewDownloadScope(source) &&
      pin.path === item.path && pin.fileId === item.file_id && pin.directoryId === item.directory_id &&
      pin.contentRevision === item.content_revision && (item.size === undefined || pin.size === item.size)) {
    return { kind: "preview", content: cached.content, downloadPin: pin } as const;
  }
  const peer = warmPeer?.ready ? warmPeer
    : await connectWorkspaceReviewPeer(source, { runtime: selection.runtime, signal, waitMs: WORKSPACE_REVIEW_PREVIEW_PEER_WAIT_MS });
  if (!peer) return fallback;
  const attempt = new WorkspaceReviewReadAttempt(peer, () => connectWorkspaceReviewPeer(source, {
    runtime: selection.runtime, signal, waitMs: WORKSPACE_REVIEW_PREVIEW_PEER_WAIT_MS,
  }));
  const revision = item.content_revision;
  const raw = await attempt.read((peer) => peer.read({
    op: "file.preview", path: selection.path, limit: workspacePeerPreviewLimit, content_revision: revision,
  }, signal));
  assertWorkspaceReadActive(signal);
  if (sessionEpochChanged(epoch)) throw new DOMException("The workspace review session changed", "AbortError");
  const content = parsePreviewRange(raw, { path: selection.path, revision: item.content_revision, size: item.size, offset: 0, limit: workspacePeerPreviewLimit });
  if (!content) return fallback;
  return {
    kind: "preview",
    content,
    downloadPin: pinWorkspaceFilePreview(source, epoch, item, content.size),
  } as const;
}

export function supportsWorkspacePreviewRanges(runtime: RuntimeDevice | undefined) {
  const capabilities = runtime?.metadata.capabilities;
  return Array.isArray(capabilities) && capabilities.includes(WORKSPACE_REVIEW_PREVIEW_RANGES_CAPABILITY);
}

export async function readPeerPreviewRange(
  source: ProjectDirectorySource,
  request: { readonly pin: WorkspacePreviewDownloadPin; readonly offset: number; readonly runtime: RuntimeDevice | undefined },
  signal: AbortSignal,
) {
  assertWorkspaceReadActive(signal);
  const { pin, offset, runtime } = request;
  if (sessionEpochChanged(pin.epoch) || pin.scope !== workspacePreviewDownloadScope(source)) {
    throw new DOMException("The workspace preview belongs to a previous session", "AbortError");
  }
  if (!supportsWorkspacePreviewRanges(runtime) || offset <= 0 || offset >= pin.size || offset > previewByteLimit - 4) return null;
  const peer = await connectWorkspaceReviewPeer(source, { runtime, signal });
  if (!peer) return null;
  const limit = Math.min(workspacePeerPreviewLimit, previewByteLimit - offset);
  const attempt = new WorkspaceReviewReadAttempt(peer, () => connectWorkspaceReviewPeer(source, {
    runtime, signal, waitMs: WORKSPACE_REVIEW_PREVIEW_PEER_WAIT_MS,
  }));
  const raw = await attempt.read((peer) => peer.read({
    op: "file.preview", path: pin.path, content_revision: pin.contentRevision, preview_offset: offset, limit,
  }, signal));
  assertWorkspaceReadActive(signal);
  if (sessionEpochChanged(pin.epoch)) throw new DOMException("The workspace review session changed", "AbortError");
  return parsePreviewRange(raw, { path: pin.path, revision: pin.contentRevision, size: pin.size, offset, limit });
}

export async function readPeerGitHistory(
  source: ProjectDirectorySource,
  options: { readonly runtime?: RuntimeDevice; readonly limit: number; readonly offset?: number; readonly head?: string },
  signal: AbortSignal,
) {
  assertWorkspaceReadActive(signal);
  const offset = options.offset ?? 0;
  const requestedOffset = historySchema.shape.head.safeParse(options.head).success
    ? workspaceReviewHistoryOffsetSchema.safeParse(offset).data : undefined;
  const peer = requestedOffset
    ? await connectWorkspaceReviewPeer(source, { runtime: options.runtime, signal })
    : await readWorkspaceGitPeer(source, { runtime: options.runtime, signal });
  if (!peer) return null;
  const attempt = new WorkspaceReviewReadAttempt(peer, () => connectWorkspaceReviewPeer(source, {
    runtime: options.runtime, signal, waitMs: WORKSPACE_REVIEW_INITIAL_GIT_WAIT_MS,
  }));
  return await attempt.read(async (peer) => {
    const continuation = offset && options.head ? peer.historyCursors.get(`${options.head}:${offset}`) : undefined;
    const historyOffset = !continuation && peer.supportsHistoryPositions ? requestedOffset : undefined;
    if (offset && !continuation && !historyOffset) return null;
    // The peer cursor also binds the original wire selector, which may be
    // absent on the first page before HEAD was known.
    const ref = continuation ? continuation.ref : options.head;
    const raw = await peer.read({
      op: "git.history", limit: options.limit, ref, cursor: continuation?.cursor, history_offset: historyOffset,
    }, signal);
    if (raw === undefined) return undefined;
    assertWorkspaceReadActive(signal);
    if (offset > 0) assertWorkspaceReviewGitHistoryCurrent(raw);
    const parsed = historySchema.safeParse(raw);
    if (!parsed.success) return null;
    const result = parsed.data;
    if ((options.head && result.head !== options.head) ||
      result.commits.length > options.limit || result.next_offset !== offset + result.commits.length ||
      result.has_more !== !!result.next_cursor || (result.has_more && !result.commits.length)) return null;
    if (result.next_cursor) {
      if (peer.historyCursors.size >= 32) {
        const oldest = peer.historyCursors.keys().next();
        if (!oldest.done) peer.historyCursors.delete(oldest.value);
      }
      peer.historyCursors.set(`${result.head}:${result.next_offset}`, { cursor: result.next_cursor, ref });
    }
    return result;
  }) ?? null;
}

export async function readPeerGitBranches(
  source: ProjectDirectorySource,
  runtime: RuntimeDevice | undefined,
  signal: AbortSignal,
) {
  assertWorkspaceReadActive(signal);
  const peer = await readWorkspaceGitPeer(source, { runtime, signal });
  const attempt = new WorkspaceReviewReadAttempt(peer, () => connectWorkspaceReviewPeer(source, {
    runtime, signal, waitMs: WORKSPACE_REVIEW_INITIAL_GIT_WAIT_MS,
  }));
  return await attempt.read((peer) => readWorkspacePeerBranches((wire) => peer.read(wire, signal))) ?? null;
}

export async function readWorkspaceGitPeer(source: ProjectDirectorySource, options: {
  readonly runtime: RuntimeDevice | undefined;
  readonly signal: AbortSignal;
}) {
  assertWorkspaceReadActive(options.signal);
  const warm = workspaceReviewPeer(source, options.runtime);
  if (warm || !options.runtime) return warm;
  return connectWorkspaceReviewPeer(source, { ...options, waitMs: WORKSPACE_REVIEW_INITIAL_GIT_WAIT_MS });
}
