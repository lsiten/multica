import { queryOptions, useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../api";
import type { MoveDelivery, SaveDelivery } from "../api/project-delivery";

const deliveryRoot = (workspaceId: string) => ["project-delivery", workspaceId] as const;
const projectDeliveryKey = (workspaceId: string, projectId: string) => [...deliveryRoot(workspaceId), projectId] as const;

export function projectDeliveryOptions(workspaceId: string, projectId: string) {
  return queryOptions({
    queryKey: projectDeliveryKey(workspaceId, projectId),
    queryFn: ({ signal }) => api.getProjectDelivery(projectId, signal),
    enabled: !!projectId,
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
    onSettled: () => client.invalidateQueries({ queryKey: projectDeliveryKey(workspaceId, projectId) }),
  });
}

export function useMoveProjectDelivery(workspaceId: string, projectId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: MoveDelivery) => api.moveProjectDelivery(projectId, input),
    onSettled: () => client.invalidateQueries({ queryKey: projectDeliveryKey(workspaceId, projectId) }),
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
