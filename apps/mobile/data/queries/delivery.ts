import { queryOptions } from "@tanstack/react-query";
import { api } from "@/data/api";

export const deliveryOptions = (ws: string, id: string) =>
  queryOptions({
    queryKey: ["project-delivery", ws, id] as const,
    queryFn: ({ signal }) => api.projectDelivery(ws, id, signal),
    enabled: !!ws && !!id,
    staleTime: 0,
    refetchInterval: 15_000,
  });

export const handoffOptions = (ws: string, id: string) =>
  queryOptions({
    queryKey: ["issue-handoff", ws, id] as const,
    queryFn: ({ signal }) => api.workflowHandoff(ws, id, signal),
    enabled: !!ws && !!id,
    staleTime: 0,
    refetchInterval: 15_000,
  });
