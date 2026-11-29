import { infiniteQueryOptions, queryOptions, type QueryClient } from "@tanstack/react-query";
import type { GitHistoryPage, ReviewFilePage, ReviewManifest } from "@multica/core/types/local-review-pages";
import type { LocalIndexView } from "@multica/core/types/local-review-index";
import { WORKSPACE_REVIEW_INITIAL_GIT_WAIT_MS, WorkspaceReviewReadAttempt } from "@multica/core/api/workspace-review-peer";
import { api } from "@/data/api";
import {
  gitHistoryPageSize,
  projectDirectoryReviewRequest,
  type GitComparisonSelection,
  type ProjectDirectoryRead,
  type ProjectDirectorySource,
} from "@/data/project-directory";
import { cachedDirectoryRuntime, projectDirectoryKey } from "@/data/queries/project-directory";
import { currentSessionEpoch, sessionEpochChanged } from "@/data/session-epoch";
import { assertWorkspaceReadActive } from "@/data/workspace-review-channel";
import { readPeerGitBranches, readPeerGitHistory, readWorkspaceGitPeer } from "@/data/workspace-review-metadata";
import { connectWorkspaceReviewPeer } from "@/data/workspace-review-peers";

const checkoutKey = (source: ProjectDirectorySource) =>
  [...projectDirectoryKey(source), undefined, "git"] as const;

const onDemand = {
  retry: false,
  staleTime: Infinity,
  refetchOnReconnect: false,
  refetchOnWindowFocus: false,
} as const;

const firstHistoryPage: { readonly offset: number; readonly head?: string } = { offset: 0 };
const metadataLimit = 50;
const metadataStaleTime = 15_000;
const metadataRetention = 60_000;
const patchLimit = 100;

type ReadContext = { readonly signal: AbortSignal; readonly client: QueryClient };
type ComparisonRead = Extract<ProjectDirectoryRead, { readonly action: "git_manifest" | "files" | "index" | "file" }>;

async function readComparison(source: ProjectDirectorySource, read: ComparisonRead, { signal, client }: ReadContext) {
  assertWorkspaceReadActive(signal);
  const epoch = currentSessionEpoch();
  const runtime = cachedDirectoryRuntime(client, source);
  const peer = await readWorkspaceGitPeer(source, { runtime, signal });
  const attempt = new WorkspaceReviewReadAttempt(peer, () => connectWorkspaceReviewPeer(source, {
    runtime, signal, waitMs: WORKSPACE_REVIEW_INITIAL_GIT_WAIT_MS,
  }));
  const request = projectDirectoryReviewRequest(source, read);
  const page = await attempt.read((peer) => peer.git.read(request, (wire) => peer.read(wire, signal)));
  assertWorkspaceReadActive(signal);
  if (sessionEpochChanged(epoch)) throw new DOMException("The checkout review session changed", "AbortError");
  return page ?? api.executeProjectDirectory(source, read, signal);
}

class CheckoutPageMismatch extends Error {
  constructor() {
    super("Checkout page no longer matches the selected snapshot");
  }
}

export const checkoutHistoryOptions = (source: ProjectDirectorySource) =>
  infiniteQueryOptions({
    ...onDemand,
    queryKey: [...checkoutKey(source), "history"] as const,
    initialPageParam: firstHistoryPage,
    queryFn: async ({ signal, client, pageParam }): Promise<GitHistoryPage | null> => {
      const read = { ...pageParam, limit: gitHistoryPageSize } as const;
      const peer = await readPeerGitHistory(source, { ...read, runtime: cachedDirectoryRuntime(client, source) }, signal);
      assertWorkspaceReadActive(signal);
      const page = peer ?? await api.executeProjectDirectory(source, { action: "git_history", ...read }, signal);
      if (page && "commits" in page && page.commits.length <= gitHistoryPageSize) return page;
      if (pageParam.offset) throw new CheckoutPageMismatch();
      return null;
    },
    getNextPageParam: (last) => last?.has_more && last.head ? { offset: last.next_offset, head: last.head } : undefined,
  });

export const checkoutBranchesOptions = (source: ProjectDirectorySource) => queryOptions({
  ...onDemand,
  queryKey: [...checkoutKey(source), "branches"] as const,
  queryFn: async ({ signal, client }): Promise<string[] | null> => {
    const peer = await readPeerGitBranches(source, cachedDirectoryRuntime(client, source), signal);
    assertWorkspaceReadActive(signal);
    const page = peer ?? await api.executeProjectDirectory(source, { action: "branches" }, signal);
    return page && "branches" in page ? [...new Set(page.branches)] : null;
  },
  staleTime: ({ state: { data } }) => data?.length ? metadataStaleTime : 0,
  gcTime: metadataRetention,
});

export const checkoutIndexOptions = (source: ProjectDirectorySource) => queryOptions({
  ...onDemand,
  queryKey: [...checkoutKey(source), "index-overview"] as const,
  queryFn: async (context) => {
    const page = await readComparison(source, { action: "index", indexSide: "overview" }, context);
    return page && "kind" in page && page.kind === "index" && !page.version_id &&
      !page.staged_version_id && !page.unstaged_version_id ? page.status : null;
  },
  staleTime: ({ state: { data } }) => data ? metadataStaleTime : 0,
  gcTime: metadataRetention,
});

type Snapshot = Pick<ReviewManifest, "header" | "version_id">;

function matchesHeader(page: ReviewManifest, snapshot: Snapshot) {
  const a = page.header;
  const b = snapshot.header;
  return a.repository === b.repository && a.branch === b.branch && a.target === b.target &&
    a.head === b.head && a.base === b.base && a.target_head === b.target_head &&
    a.committed === b.committed && a.dirty === b.dirty && a.commit_only === b.commit_only;
}

export const checkoutChangesOptions = (source: ProjectDirectorySource, selection: GitComparisonSelection) =>
  queryOptions({
    ...onDemand,
    queryKey: [...checkoutKey(source), "comparison", selection] as const,
    queryFn: async (context): Promise<ReviewManifest | null> => {
      const page = await readComparison(source, { action: "git_manifest", comparison: selection, limit: metadataLimit }, context);
      return page && "header" in page && page.git_metadata_only === true && page.page.files.length <= metadataLimit
        ? page
        : null;
    },
    staleTime: ({ state: { data } }) => data ? metadataStaleTime : 0,
    gcTime: metadataRetention,
  });

// Keep paging tied to the opened snapshot so reopening only revalidates the first page.
export const checkoutChangePagesOptions = (source: ProjectDirectorySource, snapshot: ReviewManifest | null | undefined) =>
  infiniteQueryOptions({
    ...onDemand,
    queryKey: [...checkoutKey(source), "comparison-pages", snapshot?.version_id] as const,
    gcTime: 0,
    enabled: !!snapshot,
    initialPageParam: 0,
    initialData: snapshot ? { pages: [snapshot], pageParams: [0] } : undefined,
    queryFn: async (context): Promise<ReviewManifest | null> => {
      const { pageParam: offset } = context;
      if (!snapshot || !offset) return snapshot ?? null;
      const page = await readComparison(source, {
        action: "files", versionId: snapshot.version_id, target: snapshot.header.target, offset, limit: metadataLimit,
      }, context);
      if (page && "header" in page && page.page.files.length <= metadataLimit &&
        page.version_id === snapshot.version_id && matchesHeader(page, snapshot)) return page;
      throw new CheckoutPageMismatch();
    },
    getNextPageParam: (last) => last?.page.has_more ? last.page.next_offset : undefined,
  });

type PatchPosition = { readonly offset: number; readonly versionId?: string };
const firstPatchPage: PatchPosition = { offset: 0 };

export type CheckoutPatchSelection = { readonly path: string } & (
  | { readonly snapshot: Snapshot }
  | { readonly status: Pick<LocalIndexView["status"], "index_id" | "head" | "branch">;
      readonly side: "staged" | "unstaged" }
);

async function capturePatchVersion(source: ProjectDirectorySource, selected: CheckoutPatchSelection, context: ReadContext) {
  if ("snapshot" in selected) {
    const { snapshot, path } = selected;
    const leaf = await readComparison(source, {
      action: "git_manifest", versionId: snapshot.version_id, filePath: path, target: snapshot.header.target, limit: 1,
    }, context);
    if (!leaf || !("header" in leaf) || leaf.parent_version_id !== snapshot.version_id ||
      leaf.page.files[0]?.path !== path || !matchesHeader(leaf, snapshot)) return undefined;
    return leaf.version_id;
  }
  const { path, side, status } = selected;
  const page = await readComparison(source, {
    action: "index", indexSide: side, indexId: status.index_id, head: status.head, branch: status.branch, filePath: path,
  }, context);
  if (!page || !("kind" in page) || page.kind !== "index") return undefined;
  return side === "staged" ? page.staged_version_id : page.unstaged_version_id;
}

export const checkoutPatchOptions = (
  source: ProjectDirectorySource,
  selected: CheckoutPatchSelection,
) => infiniteQueryOptions({
  ...onDemand,
  queryKey: [...checkoutKey(source), "patch", "snapshot" in selected ? selected.snapshot.version_id : [selected.status, selected.side], selected.path] as const,
  initialPageParam: firstPatchPage,
  gcTime: 0,
  queryFn: async (context): Promise<ReviewFilePage | null> => {
    const { pageParam, signal } = context;
    const { path } = selected;
    const target = "snapshot" in selected ? selected.snapshot.header.target : selected.status.branch;
    const versionId = pageParam.versionId ?? await capturePatchVersion(source, selected, context);
    assertWorkspaceReadActive(signal);
    if (!versionId) return null;
    const page = await readComparison(source, {
      action: "file", versionId, target, filePath: path, offset: pageParam.offset, limit: patchLimit,
    }, context);
    if (page && "preview" in page && "path" in page && (!page.page || page.page.lines.length <= patchLimit)) return page;
    if (pageParam.offset) throw new CheckoutPageMismatch();
    return null;
  },
  getNextPageParam: (last) => last?.page?.has_more ? { offset: last.page.next_line, versionId: last.version_id } : undefined,
});
