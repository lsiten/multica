import { useEffect } from "react";
import { queryOptions, useMutation, useQueryClient, type QueryFilters } from "@tanstack/react-query";
import type { HumanRequest, HumanRequestAnswer } from "@multica/core/types";
import { HumanRequestChangedSchema } from "@multica/core/human-requests/schema";
import { api } from "@/data/api";
import { useWorkspaceStore } from "@/data/workspace-store";
import { useWSSubscriptions } from "@/lib/use-ws-subscriptions";

export const humanRequestKeys = {
  all: (workspaceId: string | null) => ["human-requests", workspaceId] as const,
  detail: (workspaceId: string | null, id: string) => [...humanRequestKeys.all(workspaceId), "detail", id] as const,
  composer: (workspaceId: string, member: string, channel: "chat" | "comment", scopeId: string) =>
    [...humanRequestKeys.all(workspaceId), "composer", member, channel, scopeId] as const,
};

export function humanRequestOptions(workspaceId: string | null, id: string) {
  return queryOptions({ queryKey: humanRequestKeys.detail(workspaceId, id), queryFn: ({ signal }) => api.getHumanRequest(id, { signal, workspaceId: workspaceId ?? undefined }), enabled: !!workspaceId && !!id });
}

export function useHumanRequestsRealtime() {
  const client = useQueryClient();
  useWSSubscriptions((ws, wsId) => {
    const queryKey = humanRequestKeys.all(wsId);
    const refresh = (filters: QueryFilters) => {
      // Invalidation alone joins an outstanding first read. Its pre-event
      // answer could otherwise leave an already resolved card actionable.
      void client.cancelQueries({ ...filters, fetchStatus: "fetching" });
      void client.invalidateQueries(filters);
    };
    return [
      ws.on("human-request:changed", payload => {
        const change = HumanRequestChangedSchema.safeParse(payload).data;
        refresh({
          queryKey,
          predicate: ({ queryKey: [, , kind, id, channel, scopeId] }) => {
            if (!change) return true;
            if (kind === "detail") return id === change.request_id;
            if (kind !== "composer") return true;
            const target = channel === "chat" ? change.chat_session_id : change.issue_id;
            return target === undefined || target === scopeId;
          },
        });
      }),
      ws.onReconnect(() => refresh({ queryKey })),
    ];
  }, [client]);
}

export function useHumanRequestExpiry(request?: HumanRequest) {
  const client = useQueryClient();
  const workspaceId = useWorkspaceStore(s => s.currentWorkspaceId);
  useEffect(() => {
    if (!request || request.status !== "pending") return;
    const timer = setTimeout(() => { void client.invalidateQueries({ queryKey: humanRequestKeys.detail(workspaceId, request.id) }); }, Math.max(0, Math.min(Date.parse(request.expires_at)-Date.now(), 2_147_483_647)));
    return () => clearTimeout(timer);
  }, [client, request, workspaceId]);
}

export function useRespondHumanRequest(id: string) {
  const client = useQueryClient();
  const workspaceId = useWorkspaceStore(s => s.currentWorkspaceId);
  return useMutation({
    mutationFn: (answer: HumanRequestAnswer) => api.respondHumanRequest(id, answer, workspaceId ?? undefined),
    onSuccess: (request) => client.setQueryData(humanRequestKeys.detail(workspaceId, id), request),
    onSettled: () => Promise.all([
      client.invalidateQueries({ queryKey: humanRequestKeys.all(workspaceId) }),
      client.invalidateQueries({ queryKey: ["requirements", workspaceId] }),
      client.invalidateQueries({ queryKey: ["issue-progress", workspaceId] }),
      client.invalidateQueries({ queryKey: ["project-delivery", workspaceId] }),
      client.invalidateQueries({ queryKey: ["issues", workspaceId] }),
    ]),
  });
}
