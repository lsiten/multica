import { infiniteQueryOptions, partialMatchKey, queryOptions, type QueryClient, type QueryFilters } from "@tanstack/react-query";
import { api } from "../api";
import { getCurrentSlug } from "../platform/workspace-storage";

import { useRecentContextStore } from "../chat/recent-context-store";
import type { ListProjectsResponse } from "../types";
import { isProjectRefused } from "./retry";
import { projectDeliveryKey } from "./delivery";
import { projectSupervisionKey } from "./supervision";
import { humanRequestKeys } from "../human-requests";

export const projectKeys = {
  all: (wsId: string) => ["projects", wsId] as const,
  replies: (wsId: string) => [...projectKeys.all(wsId), "replies"] as const,
  list: (wsId: string) => [...projectKeys.all(wsId), "list"] as const,
  detail: (wsId: string, id: string) =>
    [...projectKeys.all(wsId), "detail", id] as const,
  checkin: (wsId: string, id: string, sessionId: string) =>
    [...projectKeys.detail(wsId, id), "checkin", sessionId] as const,
  members: (wsId: string, id: string) => [...projectKeys.detail(wsId, id), "members"] as const,
  subscription: (wsId: string, id: string) =>
    [...projectKeys.detail(wsId, id), "subscription"] as const,
  // Under `all`, so the project events that already refresh the list refresh
  // the owner's overview too.
  privateOverview: (wsId: string) => [...projectKeys.all(wsId), "private-overview"] as const,
  // Under detail so the issue mutations that invalidate projectKeys.all also
  // refresh the activity feed.
  activity: (wsId: string, id: string) => [...projectKeys.detail(wsId, id), "activity"] as const,
};

// The cached list includes archived projects: it doubles as the id → project
// lookup for every issue row, breadcrumb and filter chip, and an issue in an
// archived project still needs its project's name. Surfaces that offer a
// project as a choice filter archived ones out (see isProjectArchived).
export function projectListOptions(wsId: string) {
  return queryOptions({
    queryKey: projectKeys.list(wsId),
    queryFn: () => {
      const slug = getCurrentSlug();
      return slug ? api.listProjects({ include_archived: true }, slug) : api.listProjects({ include_archived: true });
    },
    select: (data) => data.projects.filter((project) => project.workspace_id === wsId),
    retry: false,
  });
}

// Some project surfaces have their own refresh cadence and cache roots.
// They share the detail's lifetime when the project disappears.
export function projectReadFilter(wsId: string, id: string): QueryFilters {
  const prefixes = [
    projectKeys.detail(wsId, id),
    projectSupervisionKey(wsId, id),
    projectDeliveryKey(wsId, id),
    humanRequestKeys.list(wsId, { project_id: id }),
    ["project-execution-scope-bindings", wsId, id],
  ];
  return {
    predicate: ({ queryKey, state }) => {
      if (queryKey[1] !== wsId) return false;
      if (queryKey[0] === "issue-progress") return queryKey[3] === "project" && queryKey[4] === id;
      if (queryKey[0] === "project-chat-target") return queryKey[3] === id;
      if (queryKey[0] === "human-requests") {
        const matches = (request: unknown) =>
          !!request && typeof request === "object" && "project_id" in request && request.project_id === id;
        if (queryKey[2] === "detail") return matches(state.data);
        // A composer reads by issue or chat rather than by project.
        if (Array.isArray(state.data) && state.data.some(matches)) return true;
      }
      return prefixes.some(prefix => partialMatchKey(queryKey, prefix));
    },
  };
}

// Drop everything read from a project that is gone for this viewer, so no
// surface keeps showing it and a later failed refetch cannot bring it back.
// The detail itself is left to the caller, which knows whether it is in use.
function dropProjectReads(client: QueryClient, wsId: string, id: string) {
  const detail = client.getQueryCache().find({ queryKey: projectKeys.detail(wsId, id), exact: true });
  for (const query of client.getQueryCache().findAll(projectReadFilter(wsId, id))) {
    if (query !== detail) query.reset();
  }
  client.setQueryData<ListProjectsResponse>(projectKeys.list(wsId), (old) =>
    old?.projects.some((p) => p.id === id)
      ? { ...old, projects: old.projects.filter((p) => p.id !== id), total: old.total - 1 }
      : old,
  );
  useRecentContextStore.getState().forgetContext(wsId, { type: "project", id });
  return detail;
}

/** The server announced that this viewer lost the project. */
export function dropRevokedProject(client: QueryClient, wsId: string, id: string) {
  const detail = dropProjectReads(client, wsId, id);
  // A page or pin showing the project reads it again on the same event and
  // closes on the refusal. Emptied here, it would show "not found", then
  // loading, then "not found" again.
  if (!detail?.isActive()) detail?.reset();
}

export function projectDetailOptions(wsId: string, id: string) {
  return queryOptions({
    queryKey: projectKeys.detail(wsId, id),
    queryFn: async ({ client }) => {
      try {
        // Bind every attempt to the key's workspace rather than the ambient one.
        const project = await api.getProject(id, wsId ? { workspaceId: wsId } : undefined);
        if (wsId && project.workspace_id !== wsId) {
          throw new Error("project response belongs to another workspace");
        }
        return project;
      } catch (error) {
        // This read keeps running and reports the refusal, which pins and
        // recent visits clean up on, so only its data goes.
        if (isProjectRefused(error)) dropProjectReads(client, wsId, id)?.setState({ data: undefined, dataUpdatedAt: 0 });
        throw error;
      }
    },
  });
}

// Keep polling scoped to the open panel. Verify a due time against the
// server before calling it overdue, including after resuming a sleeping tab.
export function projectCheckinOptions(wsId: string, id: string, sessionId: string) {
  return queryOptions({
    queryKey: projectKeys.checkin(wsId, id, sessionId),
    queryFn: () => api.getProjectCheckin(id),
    enabled: !!sessionId,
    staleTime: 0,
    retry: false,
    networkMode: "always",
    refetchOnMount: "always",
    refetchInterval: ({ state }) => {
      if (state.error) return false;
      const run = state.data;
      if (run?.status === "running") return 1500;
      if (run?.overdue) return 15_000;
      if (!run?.next_at) return false;
      const boundary = Date.parse(run.quiet_boundary ?? "");
      const due = Date.parse(run.next_at);
      const ms = (Number.isFinite(boundary) ? Math.min(boundary, due) : due) - Date.now();
      return Number.isFinite(ms) ? (ms > 0 ? ms + 100 : 15_000) : false;
    },
  });
}

// Newest first, a page at a time. Under detail, so issue changes refresh it
// with the project detail counters.
export function projectActivityOptions(wsId: string, id: string, pageSize = 30) {
  return infiniteQueryOptions({
    queryKey: [...projectKeys.activity(wsId, id), pageSize],
    queryFn: ({ pageParam }) => api.listProjectActivity(id, { before: pageParam, limit: pageSize }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.next_cursor ?? undefined,
  });
}

export function projectMembersOptions(wsId: string, id: string) {
  return queryOptions({
    queryKey: projectKeys.members(wsId, id),
    queryFn: () => api.getProjectMembers(id),
  });
}

export function privateProjectOverviewOptions(wsId: string) {
  return queryOptions({
    queryKey: projectKeys.privateOverview(wsId),
    queryFn: () => api.listPrivateProjectsForOwner(),
    select: (data) => data.projects,
  });
}

export function projectSubscriptionOptions(wsId: string, id: string) {
  return queryOptions({
    queryKey: projectKeys.subscription(wsId, id),
    queryFn: () => api.getProjectSubscription(id),
  });
}
