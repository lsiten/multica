import { queryOptions, useMutation, useQueryClient, type QueryClient, type QueryFilters } from "@tanstack/react-query";
import { api } from "../api";
import type { MoveDelivery, SaveDelivery } from "../api/project-delivery";
import { projectSupervisionKey } from "./supervision";

const deliveryRoot = (workspaceId: string) => ["project-delivery", workspaceId] as const;
export const projectDeliveryKey = (workspaceId: string, projectId: string) => [...deliveryRoot(workspaceId), projectId] as const;

export function projectDeliveryViews(workspaceId: string): QueryFilters {
  return { queryKey: deliveryRoot(workspaceId), predicate: ({ queryKey }) => queryKey.length === 3 };
}

async function refreshDeliveryScope(client: QueryClient, workspaceId: string, projectId: string) {
  await Promise.all([
    client.invalidateQueries({ queryKey: projectDeliveryKey(workspaceId, projectId) }),
    client.invalidateQueries({ queryKey: projectSupervisionKey(workspaceId, projectId) }),
  ]);
}

export function projectDeliveryOptions(workspaceId: string, projectId: string) {
  return queryOptions({
    queryKey: projectDeliveryKey(workspaceId, projectId),
    queryFn: async ({ signal }) => {
      const result = await api.getProjectDelivery(projectId, signal);
      if (result.workspace_id && result.workspace_id !== workspaceId) throw new Error("Delivery belongs to another workspace");
      return result;
    },
    enabled: !!workspaceId && !!projectId,
    refetchInterval: 15_000,
  });
}

export function projectDeliveryHistoryKey(workspaceId: string, projectId: string, batchId: string) {
  return [...projectDeliveryKey(workspaceId, projectId), "history", batchId] as const;
}

export function issueWorkflowHandoffOptions(workspaceId: string, issueId: string) {
  return queryOptions({
    queryKey: ["issue-workflow-handoff", workspaceId, issueId] as const,
    queryFn: ({ signal }) => api.getIssueWorkflowHandoff(issueId, signal),
    enabled: !!issueId,
    refetchInterval: 10_000,
  });
}

export function useSaveProjectDelivery(workspaceId: string, projectId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: SaveDelivery) => api.saveProjectDelivery(projectId, input),
    onSettled: () => refreshDeliveryScope(client, workspaceId, projectId),
  });
}

export function useMoveProjectDelivery(workspaceId: string, projectId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: MoveDelivery) => api.moveProjectDelivery(projectId, input),
    onSettled: () => refreshDeliveryScope(client, workspaceId, projectId),
  });
}

export function useAcceptIssueWorkflowHandoff(workspaceId: string, issueId: string) {
  const client = useQueryClient();
  const key = issueWorkflowHandoffOptions(workspaceId, issueId).queryKey;
  return useMutation({
    mutationFn: (handoffId: string) => api.acceptIssueWorkflowHandoff(issueId, handoffId),
    onSuccess: (handoff) => client.setQueryData(key, handoff),
    onSettled: () => {
      void client.invalidateQueries({ queryKey: key });
      return client.invalidateQueries({ queryKey: deliveryRoot(workspaceId) });
    },
  });
}
