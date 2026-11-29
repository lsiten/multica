import { useEffect, useMemo, useState } from "react";
import { focusManager, onlineManager, useInfiniteQuery, useQueries, useQueryClient, type InfiniteData } from "@tanstack/react-query";
import { chatFileDirectories, rebindWorkspaceFileDocument, type ChatFileDirectory, type DocumentRef } from "@multica/core/chat";
import { useLocalDirectoryStore, selectCurrentLocalDirectory } from "@multica/core/chat/local-directory-store";
import type { ChatSessionFilesResponse } from "@multica/core/types";
import type { PagedReviewInput } from "@multica/core/types/local-review-pages";
import { WORKSPACE_ITEM_CAPABILITY, WORKSPACE_REVIEW_PEER_CAPABILITY, WORKSPACE_REVIEW_SEARCH_CAPABILITY } from "@multica/core/api/workspace-item";
import { useAuthStore } from "@multica/core/auth";
import { useWorkspaceFileSearch } from "./use-workspace-file-search";
import { readWorkspaceChildDirectory, readWorkspaceRootDirectory, WORKSPACE_DIRECTORY_READ_TIMEOUT_MS, type WorkspaceDirectoryEntry, type WorkspaceDirectoryPosition, type WorkspaceRootPage } from "./workspace-directory-query";
import { warmWorkspaceReviewPeer, type WorkspaceReviewPeerScope } from "../../platform/workspace-review-peers";
import { refreshWorkspaceFileListings, revalidateWorkspaceFileRoot } from "./workspace-directory-refresh";
import { useLocalDaemonStatus } from "../../platform/use-local-daemon-status";
import { useWorkspaceRuntimeCatalog } from "../../platform/use-workspace-runtime-catalog";

const INITIAL_DIRECTORY_POSITION: WorkspaceDirectoryPosition = { offset: 0 };
const DIRECTORY_STALE_MS = 60_000;
type ChildDirectoryPosition = WorkspaceDirectoryPosition & { readonly firstUpdatedAt: number };
const EMPTY_DIRECTORY_POSITIONS: Record<string, readonly ChildDirectoryPosition[]> = {};

export function useChatFileDirectory(wsId: string, sessionId: string | null | undefined, projectId: string, files: ChatSessionFilesResponse | undefined, activeDoc: DocumentRef | null, enabled: boolean, expandedDirectories: ReadonlySet<string>, searchInput: { readonly term: string; readonly mode: "name" | "content" }) {
  const searchTerm = searchInput.term;
  const accountId = useAuthStore((state) => state.status === "authenticated" ? state.user?.id : undefined);
  const client = useQueryClient();
  const current = useLocalDirectoryStore(selectCurrentLocalDirectory(wsId));
  const setCurrentDirectory = useLocalDirectoryStore((state) => state.setCurrentDirectory);
  const directories = useMemo(() => chatFileDirectories(files, projectId), [files, projectId]);
  const [selection, setSelection] = useState<Record<string, string>>({});
  const scope = JSON.stringify([wsId, accountId, sessionId, projectId]);
  const matchesDocument = (directory: ChatFileDirectory) =>
    !!activeDoc && directory.taskId === activeDoc.taskId && directory.projectResourceId === activeDoc.projectResourceId && (!activeDoc.workDir || directory.path === activeDoc.workDir);
  const matchesCurrent = (directory: ChatFileDirectory) =>
    !!current && directory.path === current.path && directory.runtimeId === current.runtimeId && directory.taskId === current.taskId && directory.projectResourceId === current.projectResourceId;
  const selected = directories.find((directory) => directory.key === selection[scope])
    ?? directories.find(matchesDocument)
    ?? directories.find(matchesCurrent)
    ?? directories[0];
  const request: PagedReviewInput | null = selected?.runtimeId ? {
    task_id: selected.taskId ?? "",
    project_resource_id: selected.projectResourceId,
    workspace_id: wsId,
    runtime_id: selected.runtimeId,
    path: selected.path,
    target: selected.branchName || "HEAD",
  } : null;
  // A registered resource authorizes reads independently of the chat entry point.
  const cacheSession = accountId && selected?.projectResourceId ? undefined : sessionId;
  const directoryKey = useMemo(() => [
    "chat-workspace-files", wsId, [accountId, cacheSession], projectId, selected?.key, selected?.path, selected?.runtimeId,
  ], [wsId, accountId, cacheSession, projectId, selected?.key, selected?.path, selected?.runtimeId]);
  const [relayScope, setRelayScope] = useState<string>();
  const directoryScope = JSON.stringify(directoryKey);
  const { runtimes, pending: runtimeMetadataPending } = useWorkspaceRuntimeCatalog(wsId, enabled && !!accountId && !!sessionId && !!request);
  const runtime = runtimes?.find((item) => item.id === selected?.runtimeId);
  const capabilities = runtime?.metadata.capabilities;
  const daemon = useLocalDaemonStatus();
  const taskDirectory = !!selected?.taskId && !selected.projectResourceId;
  const transportPending = runtimeMetadataPending || (taskDirectory && daemon.checking);
  const localTask = taskDirectory && daemon.running && !!daemon.daemonId && runtime?.daemon_id === daemon.daemonId;
  const canWarmPeer = relayScope !== directoryScope && !localTask && !(taskDirectory && daemon.checking) &&
    runtime?.status === "online" && Array.isArray(capabilities) &&
    capabilities.includes(WORKSPACE_REVIEW_PEER_CAPABILITY) && capabilities.includes(WORKSPACE_ITEM_CAPABILITY);
  const peerScope = useMemo<WorkspaceReviewPeerScope | undefined>(() => {
    if (!selected?.runtimeId) return undefined;
    const target = { runtime_id: selected.runtimeId, path: selected.path };
    if (selected.projectResourceId) return { workspaceId: wsId, target: { ...target, project_resource_id: selected.projectResourceId, scope: "checkout" } };
    if (selected.taskId) return { workspaceId: wsId, target: { ...target, task_id: selected.taskId, scope: "checkout" } };
    return undefined;
  }, [selected, wsId]);
  const warmPeer = canWarmPeer ? peerScope : undefined;
  const contentSearchPeer = Array.isArray(capabilities) && capabilities.includes(WORKSPACE_REVIEW_SEARCH_CAPABILITY) ? peerScope : undefined;
  const browsing = enabled && !transportPending && !searchTerm && !!sessionId && !!request;
  const owningDesktop = localTask && relayScope !== directoryScope;
  useEffect(() => {
    if (browsing && warmPeer) warmWorkspaceReviewPeer(warmPeer);
  }, [browsing, warmPeer]);
  const browse = useInfiniteQuery({
    queryKey: directoryKey,
    initialPageParam: INITIAL_DIRECTORY_POSITION,
    getNextPageParam: (page: WorkspaceRootPage): WorkspaceDirectoryPosition | undefined =>
      page.has_more && page.next_offset !== undefined ? { offset: page.next_offset, cursor: page.nextCursor, revision: page.listing_revision } : undefined,
    queryFn: async ({ signal, pageParam }) => {
      if (!request) throw new Error("workspace directory is unavailable");
      const timeout = AbortSignal.timeout(WORKSPACE_DIRECTORY_READ_TIMEOUT_MS);
      const cached = client.getQueryState<InfiniteData<WorkspaceRootPage>>(directoryKey);
      return readWorkspaceRootDirectory(request, {
        ...pageParam,
        authority: cached?.isInvalidated ? undefined : cached?.data?.pages[0],
        peer: warmPeer,
        preferLocal: owningDesktop,
      }, AbortSignal.any([signal, timeout]));
    },
    enabled: browsing,
    staleTime: DIRECTORY_STALE_MS,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  });
  useEffect(() => {
    if (!browsing) return;
    const revalidate = () => {
      if (focusManager.isFocused() && onlineManager.isOnline()) revalidateWorkspaceFileRoot(client, directoryKey, DIRECTORY_STALE_MS);
    };
    revalidate();
    const stopFocus = focusManager.subscribe(revalidate);
    const stopOnline = onlineManager.subscribe(revalidate);
    return () => { stopFocus(); stopOnline(); };
  }, [browsing, client, directoryKey]);
  const query = { ...browse, data: browse.data?.pages[0] };
  const rootEntries = useMemo(() => browse.data?.pages.flatMap((page) => page.entries) ?? [], [browse.data]);
  const [paging, setPaging] = useState<{ scope: string; pages: Record<string, readonly ChildDirectoryPosition[]> }>({ scope: "", pages: {} });
  const authorizedRoot = query.data?.recursive === false && !!query.data.directory_id;
  const peer = authorizedRoot ? warmPeer : undefined;
  const preferLocal = authorizedRoot && owningDesktop;
  const rootIdentity = peer || preferLocal ? [query.data?.directory_id, query.data?.directory_revision, preferLocal ? "ipc" : "peer", "warm"] : ["relay"];
  const pagingScope = JSON.stringify([directoryKey, rootIdentity]);
  const positions = paging.scope === pagingScope ? paging.pages : EMPTY_DIRECTORY_POSITIONS;
  const requireAuthoritativeChildren = () => {
    setRelayScope(directoryScope);
    setPaging({ scope: "", pages: {} });
    void refreshWorkspaceFileListings(client, { queryKey: directoryKey, predicate: (query) => query.queryKey.at(-1) !== "warm" });
  };
  const openedPaths = useMemo(() => query.data?.recursive === false ? [...expandedDirectories].filter((path) => {
    const ancestors = path.split("/").slice(0, -1);
    return ancestors.every((_, index) => expandedDirectories.has(ancestors.slice(0, index + 1).join("/")))
      && rootEntries.some((entry) => entry.directory && (entry.path === path || path.startsWith(`${entry.path}/`)));
  }).sort() : [], [expandedDirectories, query.data?.recursive, rootEntries]);
  const childOptions = ({ path, offset, cursor, revision }: WorkspaceDirectoryPosition & { path: string }) => ({
    queryKey: [...directoryKey, path, offset, revision, ...rootIdentity],
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      if (!request) throw new Error("workspace directory is unavailable");
      return readWorkspaceChildDirectory(request, { path, offset, cursor, revision, peer, preferLocal }, AbortSignal.any([signal, AbortSignal.timeout(WORKSPACE_DIRECTORY_READ_TIMEOUT_MS)]));
    },
    enabled: browsing,
    staleTime: DIRECTORY_STALE_MS, retry: false,
    refetchOnMount: offset === 0,
    refetchOnWindowFocus: offset === 0,
    refetchOnReconnect: offset === 0,
  });
  const firstPages = useQueries({ queries: openedPaths.map((path) => childOptions({ path, ...INITIAL_DIRECTORY_POSITION })) });
  const pageRequests = useMemo(() => openedPaths.flatMap((path, index) => {
    const first = firstPages[index];
    if (!first?.isSuccess || first.isFetching) return [];
    return (positions[path] ?? []).filter(({ firstUpdatedAt }) => firstUpdatedAt === first.dataUpdatedAt)
      .map((position) => ({ path, ...position }));
  }), [openedPaths, firstPages, positions]);
  const continuations = useQueries({ queries: pageRequests.map(childOptions) });
  const childrenByPath = useMemo(() => {
    const folders = new Map(openedPaths.map((path, index) => [path, [firstPages[index]!]]));
    pageRequests.forEach(({ path, revision }, index) => {
      const pages = folders.get(path);
      const result = continuations[index];
      if (pages && result && pages[0]?.data?.revision === revision) pages.push(result);
    });
    return folders;
  }, [openedPaths, firstPages, pageRequests, continuations]);
  const nestedQueries = new Map(openedPaths.map((path) => {
    const pages = childrenByPath.get(path) ?? [];
    const last = pages.at(-1);
    return [path, {
      isPending: pages.some((page) => page.isPending),
      isFetching: pages.some((page) => page.isFetching),
      isError: pages.some((page) => page.isError),
      hasMore: !!last?.data?.next,
      refetch: () => {
        setPaging((previous) => previous.scope === pagingScope
          ? { scope: pagingScope, pages: { ...previous.pages, [path]: [] } }
          : previous);
        return pages[0]?.refetch();
      },
      loadMore: () => {
        const next = last?.data?.next;
        const firstUpdatedAt = pages[0]?.dataUpdatedAt;
        if (!next || !firstUpdatedAt) return;
        setPaging((previous) => {
          const current = previous.scope === pagingScope ? previous.pages : {};
          const pages = (current[path] ?? []).filter((page) => page.revision === next.revision && page.firstUpdatedAt === firstUpdatedAt);
          if (pages.some(({ offset }) => offset === next.offset)) return previous;
          return { scope: pagingScope, pages: { ...current, [path]: [...pages, { ...next, firstUpdatedAt }] } };
        });
      },
    }] as const;
  }));
  const search = useWorkspaceFileSearch(request, directoryKey, searchTerm, enabled && !transportPending && !!sessionId && searchInput.mode === "name", peer, JSON.stringify(rootIdentity), preferLocal);
  const entries = useMemo<readonly WorkspaceDirectoryEntry[]>(() => searchTerm ? search.entries : [
    ...rootEntries,
    ...Array.from(childrenByPath.values()).flatMap((pages) => pages.flatMap((page) => page.data?.entries ?? [])),
  ], [childrenByPath, rootEntries, search.entries, searchTerm]);
  useEffect(() => {
    if (!activeDoc?.fileId || !selected?.runtimeId || activeDoc.runtimeId === selected.runtimeId) return;
    const projectResourceId = selected.projectResourceId ?? activeDoc.projectResourceId;
    if (projectResourceId && selected.projectResourceId !== activeDoc.projectResourceId) return;
    const matching = entries.find((entry) => projectResourceId ? entry.file_id === activeDoc.fileId : entry.path === activeDoc.relativePath);
    if (!matching) return;
    rebindWorkspaceFileDocument(activeDoc, {
      runtimeId: selected.runtimeId,
      taskId: selected.taskId,
      workDir: selected.path,
      relativePath: matching.path,
    });
  }, [activeDoc, selected, entries]);
  const select = (key: string | null) => {
    const directory = directories.find((candidate) => candidate.key === key);
    if (!directory) return;
    setSelection((previous) => ({ ...previous, [scope]: directory.key }));
    if (directory.runtimeId) setCurrentDirectory({
      path: directory.path, taskId: directory.taskId, projectResourceId: directory.projectResourceId,
      runtimeId: directory.runtimeId, workspaceId: wsId, label: directory.label,
    });
  };
  // The first directory is the chat's current scope when there is only one
  // available root. A separate Source Control tab must be useful immediately;
  // waiting for a file click would make a valid worktree look unavailable.
  // Explicit selection still wins when multiple roots are available.
  const gitRequest: PagedReviewInput | null = request && (selection[scope] || directories.length === 1 || selected?.projectResourceId || (selected && (matchesDocument(selected) || matchesCurrent(selected))))
    ? request
    : !selected && current && (current.taskId || current.projectResourceId)
    ? { task_id: current.taskId ?? "", project_resource_id: current.projectResourceId, workspace_id: wsId, runtime_id: current.runtimeId, path: current.path, target: "HEAD" }
    : null;
  return { directories, selected, select, query, request, directoryKey, gitRequest, entries, nestedQueries, search, contentSearchPeer, transportPending, requireAuthoritativeChildren, hasMore: browse.hasNextPage, loadMore: () => browse.fetchNextPage(), refresh: () => refreshWorkspaceFileListings(client, { queryKey: directoryKey }) };
}
