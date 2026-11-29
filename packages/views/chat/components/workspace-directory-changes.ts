import type { InfiniteData, QueryClient, QueryFilters, QueryKey } from "@tanstack/react-query";
import { runtimeListOptions } from "@multica/core/runtimes/queries";
import { workspacePathsOverlap, type WorkspaceTrashPage } from "@multica/core/types/workspace-file-operation";
import { z } from "zod";
import { refreshWorkspaceFileListings } from "./workspace-directory-refresh";

const directoryLocation = z.object({
  workspace_id: z.string().optional(),
  runtime_id: z.string().optional(), path: z.string().optional(), relative_path: z.string().optional(),
  task_id: z.string().optional(), project_resource_id: z.string().optional(),
});
type DirectoryLocation = z.infer<typeof directoryLocation>;
type DirectoryChange = DirectoryLocation & { readonly paths: readonly string[] };

function scopeFromListingKey(key: QueryKey): DirectoryLocation | undefined {
  const locator = key[4];
  if (typeof locator !== "string" || typeof key[5] !== "string" || typeof key[6] !== "string") return undefined;
  const relative_path = typeof key[8] === "number" && typeof key[7] === "string" ? key[7] : undefined;
  const location = { runtime_id: key[6], path: key[5], relative_path };
  if (locator.startsWith("resource:")) return { ...location, project_resource_id: locator.slice(9) };
  if (locator.startsWith("task:")) return { ...location, task_id: locator.slice(5) };
  return undefined;
}

function sameLocator(a: DirectoryLocation, b: DirectoryLocation) {
  return a.runtime_id === b.runtime_id && (
    (!!a.project_resource_id && a.project_resource_id === b.project_resource_id) ||
    (!!a.task_id && a.task_id === b.task_id)
  );
}

export async function refreshWorkspaceDirectoryChanges(
  client: QueryClient, workspaceId: string, changed: readonly DirectoryChange[],
) {
  const queryKey = ["chat-workspace-files", workspaceId];
  const runtimes = client.getQueryData(runtimeListOptions(workspaceId).queryKey);
  const runtimeById = new Map(runtimes?.map((runtime) => [runtime.id, runtime]));
  const cached = client.getQueryCache().findAll({ queryKey });
  const locations = changed.map((change) => {
    if (change.path) return change;
    const bound = cached.map((query) => scopeFromListingKey(query.queryKey))
      .find((location) => location && sameLocator(location, change));
    return bound?.path ? { ...change, path: bound.path } : change;
  });

  const affected = (candidate: DirectoryLocation | undefined) => !!candidate && locations.some((change) => {
    const sameRuntime = candidate.runtime_id === change.runtime_id;
    const changedRoot = change.path;
    if (!changedRoot || !candidate.path) return sameRuntime;
    const folder = { root: candidate.path, relative: candidate.relative_path };
    if (!change.paths.some((relative) => workspacePathsOverlap({ root: changedRoot, relative }, folder))) return false;
    if (sameRuntime) return true;
    const from = runtimeById.get(change.runtime_id ?? "");
    const to = runtimeById.get(candidate.runtime_id ?? "");
    // Unknown host identity keeps overlapping caches eligible. A known
    // daemon and owner match the server's filesystem-wide mutation scope.
    return !from || !to || (
      !!from.daemon_id && from.daemon_id === to.daemon_id && from.owner_id === to.owner_id
    );
  });

  const invalidations: QueryFilters[] = [
    {
      queryKey: ["git-uncommitted-overview"],
      predicate: (query) => {
        const directory = directoryLocation.safeParse(query.meta?.workspaceDirectory).data;
        return directory?.workspace_id === workspaceId && affected(directory);
      },
    },
    {
      queryKey: ["chat-workspace-file-content", workspaceId],
      predicate: (query) => affected(directoryLocation.safeParse(query.meta?.workspaceDirectory).data),
    },
  ];
  const trash: QueryFilters = {
    queryKey: ["workspace-file-trash", workspaceId],
    predicate: (query) => affected(directoryLocation.safeParse(query.meta?.workspaceDirectory).data),
  };
  await Promise.all([
    refreshWorkspaceFileListings(client, {
      queryKey, predicate: (query) => affected(scopeFromListingKey(query.queryKey)),
    }),
    ...invalidations.map(async (filters) => {
      // A first fetch with no cached result otherwise survives invalidation.
      await client.cancelQueries(filters);
      await client.invalidateQueries(filters);
    }),
    (async () => {
      await client.cancelQueries(trash);
      client.setQueriesData<InfiniteData<WorkspaceTrashPage, number>>(trash, (data) =>
        data && data.pages.length > 1
          ? { pages: data.pages.slice(0, 1), pageParams: data.pageParams.slice(0, 1) }
          : undefined);
      await client.invalidateQueries(trash);
    })(),
  ]);
}
