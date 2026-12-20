import { focusManager, infiniteQueryOptions, onlineManager, queryOptions, type InfiniteData, type QueryClient, type QueryFilters, type QueryKey } from "@tanstack/react-query";
import { workspacePathContains, workspacePathsOverlap } from "@multica/core/types/workspace-file-operation";
import type { workspaceFileListSchema } from "@multica/core/types/local-review-pages";
import type { z } from "zod";
import { api, ApiError } from "@/data/api";
import {
  directoryPageSize,
  previewByteLimit,
  pinWorkspaceFilePreview,
  relativeDirectoryPathSchema,
  type ProjectDirectorySource,
  type WorkspacePreviewSelection,
} from "@/data/project-directory";
import { runtimeListOptions } from "@/data/queries/runtimes";
import {
  readPeerDirectory, readPeerPreview, resolveProjectWorkspaceItem, type CachedWorkspacePreview,
} from "@/data/workspace-review-metadata";
import { currentSessionEpoch, sessionEpochChanged } from "@/data/session-epoch";
import { assertWorkspaceReadActive } from "@/data/workspace-review-channel";

const projectDirectoryOwnerKey = (owner: Pick<ProjectDirectorySource, "workspaceId" | "userId">) =>
  ["project-directory", owner.workspaceId, owner.userId] as const;

export const projectDirectoryKey = (source: ProjectDirectorySource) =>
  [
    ...projectDirectoryOwnerKey(source),
    source.projectId,
    source.taskId ? "task:"+source.taskId : source.resourceId,
    source.runtimeId,
    source.rootPath,
  ] as const;

const directoryKey = (source: ProjectDirectorySource) =>
  [...projectDirectoryKey(source), source.chatSessionId] as const;

// Listings are authorized against the registered resource in both entry points.
const folderKey = (source: ProjectDirectorySource, path: string) =>
  [...projectDirectoryKey(source), undefined, "entries", path] as const;

type DirectoryPage = {
  readonly entries: z.infer<typeof workspaceFileListSchema>["entries"];
  readonly nextOffset?: number;
  readonly listingRevision?: string;
  readonly directoryId?: string;
  readonly operationsSupported?: true;
  readonly metadataOnly?: true;
};
type DirectoryPosition = { readonly offset: number; readonly revision?: string };
const directoryStaleTime = 60_000;
const previewBodyStaleTime = 60_000;

function firstProjectPage<T, Position>(data: InfiniteData<T, Position> | undefined): InfiniteData<T, Position> | undefined {
  return data && data.pages.length > 1
    ? { pages: data.pages.slice(0, 1), pageParams: data.pageParams.slice(0, 1) }
    : undefined;
}

async function restartProjectPages(client: QueryClient, pages: QueryFilters, invalidate: QueryFilters) {
  await client.cancelQueries(invalidate);
  // Infinite query refetches replay stored offsets. Keep the visible first
  // page while removing continuations from the previous snapshot.
  client.setQueriesData<InfiniteData<unknown>>(pages, firstProjectPage);
  await client.invalidateQueries(invalidate);
}

export function refreshDirectoryEntries(client: QueryClient, source: ProjectDirectorySource, relativePath: string) {
  const listing = { queryKey: folderKey(source, relativePath), exact: true };
  return restartProjectPages(client, listing, listing);
}

export function watchDirectoryEntries(client: QueryClient, source: ProjectDirectorySource, relativePath: string) {
  const queryKey = folderKey(source, relativePath);
  const revalidate = () => {
    if (!focusManager.isFocused() || !onlineManager.isOnline()) return;
    const state = client.getQueryState<InfiniteData<DirectoryPage | null, DirectoryPosition>>(queryKey);
    if (!state?.data || state.fetchStatus !== "idle" ||
      (!state.isInvalidated && Date.now() - state.dataUpdatedAt < directoryStaleTime)) return;
    const first = firstProjectPage(state.data);
    if (first) client.setQueryData(queryKey, first, { updatedAt: state.dataUpdatedAt });
    void client.refetchQueries({ queryKey, exact: true, type: "active" }, { cancelRefetch: false });
  };
  revalidate();
  const stopFocus = focusManager.subscribe(revalidate);
  const stopOnline = onlineManager.subscribe(revalidate);
  return () => { stopFocus(); stopOnline(); };
}

type ProjectDirectoryChange = {
  readonly runtimeId: string;
  readonly rootPath: string;
  readonly paths: readonly string[];
};

export function invalidateProjectDirectories(
  client: QueryClient, owner: Pick<ProjectDirectorySource, "workspaceId" | "userId">, changes: readonly ProjectDirectoryChange[],
) {
  const runtimes = client.getQueryData(runtimeListOptions(owner.workspaceId).queryKey);
  const runtimeById = new Map(runtimes?.map((runtime) => [runtime.id, runtime]));
  const queryKey = projectDirectoryOwnerKey(owner);
  const affected = (key: QueryKey) => {
    const [, , , , , runtime, root, , kind, path] = key;
    if (typeof root !== "string" || typeof runtime !== "string") return false;
    const relative = (kind === "entries" || kind === "item" || kind === "preview" || kind === "preview-body")
      && typeof path === "string" ? path : undefined;
    const candidate = { root, relative };
    // History and pinned comparisons only change scope when the checkout
    // itself moves. Writes inside it affect the working status.
    const matchesPath = kind === "git" && path !== "index-overview" ? workspacePathContains : workspacePathsOverlap;
    return changes.some((change) => {
      if (!change.paths.some((relative) => matchesPath({ root: change.rootPath, relative }, candidate))) return false;
      if (change.runtimeId === runtime) return true;
      const from = runtimeById.get(change.runtimeId);
      const to = runtimeById.get(runtime);
      return !from || !to || (!!from.daemon_id && from.daemon_id === to.daemon_id && from.owner_id === to.owner_id);
    });
  };
  return restartProjectPages(client, {
    queryKey,
    predicate: ({ queryKey: key }) => (key[8] === "entries" || key[8] === "trash" ||
      (key[8] === "git" && key[9] === "history")) && affected(key),
  }, { queryKey, predicate: (query) => affected(query.queryKey) });
}

export function cachedDirectoryRuntime(client: QueryClient, source: ProjectDirectorySource) {
  return client.getQueryData(runtimeListOptions(source.workspaceId).queryKey)?.find(({ id }) => id === source.runtimeId);
}

export const directoryRowIdentityOptions = (
  source: ProjectDirectorySource,
  selection: WorkspacePreviewSelection & { readonly directory: boolean },
) => queryOptions({
  queryKey: [...directoryKey(source), "item", selection.path, selection.directoryId, selection.size, selection.directory] as const,
  queryFn: async ({ signal }) => {
    const item = await resolveProjectWorkspaceItem(source, selection.path, signal);
    return item.path === selection.path && item.directory === selection.directory &&
      (!selection.directoryId || item.directory_id === selection.directoryId) &&
      (selection.directory || selection.size === undefined || item.size === undefined || selection.size === item.size)
      ? item : null;
  },
  staleTime: 0,
  gcTime: 0,
  retry: false,
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
});

const onDemand = {
  retry: false,
  refetchOnMount: false,
  refetchOnReconnect: false,
  refetchOnWindowFocus: false,
} as const;

export const directoryEntriesOptions = (source: ProjectDirectorySource, relativePath: string) =>
  infiniteQueryOptions<DirectoryPage | null, Error, InfiniteData<DirectoryPage | null, DirectoryPosition>, ReturnType<typeof folderKey>, DirectoryPosition>({
    ...onDemand,
    staleTime: directoryStaleTime,
    queryKey: folderKey(source, relativePath),
    initialPageParam: { offset: 0 },
    queryFn: async ({ pageParam, signal, client }): Promise<DirectoryPage | null> => {
      const { offset, revision } = pageParam;
      const root = folderKey(source, "");
      const authority = client.getQueryData<InfiniteData<DirectoryPage | null>>(root)?.pages[0];
      const peer = await readPeerDirectory(source, {
        path: relativePath, offset, revision, limit: directoryPageSize,
        authoritative: !authority || !!client.getQueryState(root)?.isInvalidated,
        runtime: cachedDirectoryRuntime(client, source),
      }, signal);
      if (peer && (!revision || revision === peer.listing_revision)) return {
        // The read peer carries file attributes. IDs and permissions are
        // obtained from the authenticated workspace projection.
        entries: peer.entries.filter(({ path }) => relativeDirectoryPathSchema.safeParse(path).success),
        nextOffset: peer.has_more ? peer.next_offset : undefined,
        ...(peer.listing_revision ? { listingRevision: peer.listing_revision } : {}),
        directoryId: peer.directoryAuthority?.directory_id ?? authority?.directoryId,
        ...((peer.directoryAuthority?.file_operations_supported ?? authority?.operationsSupported) ? { operationsSupported: true } : {}),
        metadataOnly: true,
      };
      assertWorkspaceReadActive(signal);
      const page = await api.executeProjectDirectory(
        source,
        { action: "workspace_files", relativePath, offset, revision },
        signal,
      );
      if (!page || !("entries" in page) || page.recursive !== false || page.truncated) {
        if (revision) throw new Error("Directory continuation unavailable");
        return null;
      }
      if (revision && revision !== page.listing_revision) throw new Error("Directory changed. Refresh to continue.");
      const prefix = relativePath ? `${relativePath}/` : "";
      if (page.entries.some(({ path }) =>
        !path.startsWith(prefix) || !path.slice(prefix.length) || path.slice(prefix.length).includes("/"),
      )) return null;
      return {
        entries: page.entries.filter(({ path }) => relativeDirectoryPathSchema.safeParse(path).success),
        nextOffset: page.has_more ? page.next_offset : undefined,
        ...(page.listing_revision ? { listingRevision: page.listing_revision } : {}),
        ...(page.directory_id ? { directoryId: page.directory_id } : {}),
        ...(page.file_operations_supported === true && page.file_operation_identity_supported === true
          ? { operationsSupported: true }
          : {}),
      };
    },
    getNextPageParam: (page) => page?.nextOffset === undefined ? undefined : { offset: page.nextOffset, revision: page.listingRevision },
  });

export const directoryPreviewOptions = (
  source: ProjectDirectorySource,
  relativePath: string,
  selection?: Omit<WorkspacePreviewSelection, "path">,
) =>
  queryOptions({
    ...onDemand,
    queryKey: [...directoryKey(source), "preview", relativePath, selection?.fileId, selection?.directoryId, selection?.size] as const,
    gcTime: 0,
    queryFn: async ({ signal, client }) => {
      const epoch = currentSessionEpoch();
      const bodyKey = [...projectDirectoryKey(source), undefined, "preview-body", relativePath, epoch] as const;
      const peer = await readPeerPreview(source, {
        ...selection, path: relativePath, runtime: cachedDirectoryRuntime(client, source),
      }, signal, () => {
        const body = client.getQueryState<CachedWorkspacePreview>(bodyKey);
        return body && !body.isInvalidated && Date.now() - body.dataUpdatedAt < previewBodyStaleTime ? body.data : undefined;
      });
      assertWorkspaceReadActive(signal);
      if (sessionEpochChanged(epoch)) throw new DOMException("The workspace review session changed", "AbortError");
      if (peer?.kind === "preview") {
        if (peer.downloadPin && peer.downloadPin !== client.getQueryData<CachedWorkspacePreview>(bodyKey)?.downloadPin) {
          client.setQueryData<CachedWorkspacePreview>(bodyKey, { content: peer.content, downloadPin: peer.downloadPin });
        }
        return { ...peer.content, downloadPin: peer.downloadPin };
      }
      if (peer?.kind === "unavailable") return null;
      let page;
      try {
        page = await api.executeProjectDirectory(source, {
          action: "file_content", relativePath, fileId: peer?.fileId ?? selection?.fileId, revision: peer?.revision,
        }, signal);
      } catch (error) {
        if (error instanceof ApiError && (
          error.status === 415 ||
          (error.status === 409 && error.body && typeof error.body === "object" &&
            "error" in error.body && typeof error.body.error === "string" &&
            error.body.error.trim() === "workspace file is not UTF-8 text")
        )) return null;
        throw error;
      }
      assertWorkspaceReadActive(signal);
      if (sessionEpochChanged(epoch)) throw new DOMException("The workspace review session changed", "AbortError");
      if (
        !page ||
        !("content" in page) ||
        "version_id" in page ||
        page.path !== relativePath ||
        (selection?.fileId && page.file_id && page.file_id !== selection.fileId) ||
        (selection?.directoryId && page.directory_id && page.directory_id !== selection.directoryId) ||
        page.content.next_offset > previewByteLimit ||
        page.content.text.includes("\0")
      ) {
        return null;
      }
      return { ...page.content, downloadPin: pinWorkspaceFilePreview(source, epoch, page, page.content.size) };
    },
  });

export const directoryTrashOptions = (source: ProjectDirectorySource) =>
  infiniteQueryOptions({
    ...onDemand,
    refetchOnMount: ({ state }: { state: { isInvalidated: boolean } }) => state.isInvalidated,
    queryKey: [...directoryKey(source), "trash"] as const,
    initialPageParam: 0,
    queryFn: async ({ signal, pageParam }) => {
      const page = await api.executeProjectDirectory(source, { action: "workspace_trash", offset: pageParam }, signal);
      return page && "kind" in page && page.kind === "workspace_trash" ? page : null;
    },
    getNextPageParam: (page) => page?.has_more ? page.next_offset : undefined,
  });
