import type { InfiniteData, QueryClient, QueryFilters, QueryKey } from "@tanstack/react-query";
import type { WorkspaceDirectoryPosition, WorkspaceRootPage } from "./workspace-directory-query";

// Child keys extend the directory scope with a relative path and numeric offset.
const directoryScopeLength = 7;
const isRoot = (key: QueryKey) => key.length === directoryScopeLength;
const childOffset = (key: QueryKey) => {
  const offset = key[directoryScopeLength + 1];
  return typeof offset === "number" ? offset : undefined;
};
const isContinuation = (key: QueryKey) => (childOffset(key) ?? 0) > 0;
const isSearch = (key: QueryKey) =>
  childOffset(key) === undefined &&
  (key[directoryScopeLength] === "search" || key[directoryScopeLength] === "content-search");

type RootPages = InfiniteData<WorkspaceRootPage, WorkspaceDirectoryPosition>;
function firstRootPage(value: RootPages | undefined): RootPages | undefined {
  return value && value.pages.length > 1
    ? { pages: value.pages.slice(0, 1), pageParams: value.pageParams.slice(0, 1) }
    : undefined;
}

export function revalidateWorkspaceFileRoot(client: QueryClient, key: QueryKey, staleTime: number) {
  const state = client.getQueryState<RootPages>(key);
  if (!state?.data || state.fetchStatus !== "idle" ||
    (!state.isInvalidated && Date.now() - state.dataUpdatedAt < staleTime)) return;
  const first = firstRootPage(state.data);
  if (first) client.setQueryData(key, first, { updatedAt: state.dataUpdatedAt });
  // The query owns in-flight deduplication even when two linked panels return together.
  void client.refetchQueries({ queryKey: key, exact: true, type: "active" }, { cancelRefetch: false });
}

export async function refreshWorkspaceFileListings(client: QueryClient, filters: QueryFilters) {
  const select = (test: (key: QueryKey) => boolean): QueryFilters => ({
    ...filters,
    predicate: (query) => test(query.queryKey) && (filters.predicate?.(query) ?? true),
  });
  await client.cancelQueries(select((key) => isRoot(key) || childOffset(key) !== undefined));
  // Infinite refetches otherwise replay all previously loaded root pages.
  client.setQueriesData<RootPages>(select(isRoot), firstRootPage);
  await Promise.all([
    client.resetQueries(select(isSearch)),
    client.invalidateQueries(select((key) => !isContinuation(key) && !isSearch(key))),
  ]);
}
