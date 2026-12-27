import { queryOptions } from "@tanstack/react-query";
import { api } from "../api";

export const projectSupervisionAll = (wsId: string) => ["project_supervision", wsId] as const;
export const projectSupervisionKey = (wsId: string, projectId: string) =>
  [...projectSupervisionAll(wsId), projectId] as const;

export function projectSupervisionOptions(wsId: string, projectId: string) {
  return queryOptions({
    queryKey: projectSupervisionKey(wsId, projectId),
    queryFn: async ({ signal }) => {
      const view = await api.getProjectSupervision(projectId, signal);
      if (view.workspace_id !== wsId) throw new Error("Supervision response belongs to another workspace");
      return view;
    },
    enabled: !!wsId && !!projectId,
    refetchInterval: 30_000,
  });
}
