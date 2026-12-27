import { useEffect } from "react";
import { queryOptions, useMutation, useQueryClient, type QueryClient, type QueryFilters } from "@tanstack/react-query";
import { api } from "../api";
import type { HumanRequest, HumanRequestAnswer } from "../types/human-request";
import { HumanRequestChangedSchema } from "./schema";
export { matchHumanTextAnswer, humanTextAnswerLabel } from "./text-answer";

export const humanRequestKeys = {
  all: (workspaceId: string) => ["human-requests", workspaceId] as const,
  details: (workspaceId: string) => [...humanRequestKeys.all(workspaceId), "detail"] as const,
  detail: (workspaceId: string, id: string) => [...humanRequestKeys.details(workspaceId), id] as const,
  list: (workspaceId: string, filters: { project_id?: string; issue_id?: string; chat_session_id?: string }) => [...humanRequestKeys.all(workspaceId), "list", filters] as const,
};

export function humanRequestOptions(workspaceId: string, id: string) {
  return queryOptions({ queryKey: humanRequestKeys.detail(workspaceId, id), queryFn: ({ signal }) => api.getHumanRequest(id, signal), enabled: !!workspaceId && !!id });
}

export function humanRequestsOptions(workspaceId: string, filters: { project_id?: string; issue_id?: string; chat_session_id?: string }) {
  return queryOptions({ queryKey: humanRequestKeys.list(workspaceId, filters), queryFn: ({ signal }) => api.listHumanRequests(filters, signal), enabled: !!workspaceId });
}

export function humanRequestChangeFilter(workspaceId: string, payload: unknown): QueryFilters {
  const queryKey = humanRequestKeys.all(workspaceId);
  const parsed = HumanRequestChangedSchema.safeParse(payload);
  if (!parsed.success) return { queryKey };
  const change: Record<string, string | undefined> = parsed.data;
  return {
    queryKey,
    predicate: ({ queryKey: [, , kind, target] }) => {
      if (kind === "detail") return target === change.request_id;
      if (kind !== "list" || !target || typeof target !== "object") return true;
      // Older events can omit scope IDs. Only exclude a list on a known mismatch.
      return Object.entries(target).every(([key, value]) =>
        !value || change[key] === undefined || change[key] === value,
      );
    },
  };
}

export function useHumanRequestExpiry(workspaceId: string, request?: HumanRequest) {
  const client = useQueryClient();
  useEffect(() => {
    if (!request || request.status !== "pending") return;
    const remaining = Date.parse(request.expires_at) - Date.now();
    // JavaScript timeouts wrap beyond about 24 days. Refetch on focus also
    // revalidates long-lived requests before a decision can be submitted.
    const timer = setTimeout(() => { void client.invalidateQueries({ queryKey: humanRequestKeys.detail(workspaceId, request.id) }); }, Math.max(0, Math.min(remaining, 2_147_483_647)));
    return () => clearTimeout(timer);
  }, [client, workspaceId, request]);
}

// Publish a confirmed decision to every mounted composer before the list
// refetch completes. A later revision may already be visible in another tab.
export function cacheHumanResponse(client: QueryClient, workspaceId: string, request: HumanRequest) {
  if (request.workspace_id !== workspaceId) return;
  client.setQueryData<HumanRequest>(humanRequestKeys.detail(workspaceId, request.id), current =>
    current && current.revision > request.revision ? current : request,
  );
  client.setQueriesData<HumanRequest[]>({
    queryKey: [...humanRequestKeys.all(workspaceId), "list"],
    predicate: ({ state }) => Array.isArray(state.data) && state.data.some(row => row.id === request.id),
  }, rows => rows?.map(row =>
    row.id === request.id && row.revision <= request.revision ? request : row,
  ));
}

export function useRespondHumanRequest(workspaceId: string, id: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (answer: HumanRequestAnswer) => api.respondHumanRequest(id, answer),
    onSuccess: request => cacheHumanResponse(client, workspaceId, request),
    onSettled: () => client.invalidateQueries({ queryKey: humanRequestKeys.all(workspaceId) }),
  });
}
