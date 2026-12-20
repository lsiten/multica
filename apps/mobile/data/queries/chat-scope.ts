import { useQuery, useQueries } from "@tanstack/react-query";
import { create } from "zustand";
import type { ChatSession } from "@multica/core/types";
import {
  canJoinChatContext,
  resolveChatExecutionScope,
  selectChatExecutionContext,
} from "@multica/core/chat/execution-scope";
import { api } from "@/data/api";
import { useAuthStore } from "@/data/auth-store";
import { useWorkspaceStore } from "@/data/workspace-store";
import { projectListOptions } from "./projects";
import { squadListOptions } from "./squads";

export type ChatScopeChoice = { key: string; projectId: string | null; squadId: string | null };
export const useChatScopeChoice = create<ChatScopeChoice>(() => ({
  key: "",
  projectId: null,
  squadId: null,
}));

function scopeOptions(wsId: string, userId: string, agentId: string) {
  return {
    queryKey: ["chat-scope", wsId, userId, agentId] as const,
    queryFn: ({ signal }: { signal: AbortSignal }) => api.chatExecutionScope(wsId, agentId, signal),
    enabled: !!(wsId && userId && agentId),
    retry: false,
    staleTime: 30_000,
  };
}

export function useGroupScopeChecks(
  ids: string[],
  context: { projectId?: string | null; squadId?: string | null },
) {
  const wsId = useWorkspaceStore((s) => s.currentWorkspaceId ?? "");
  const userId = useAuthStore((s) => s.user?.id ?? "");
  const checks = useQueries({ queries: ids.map((id) => scopeOptions(wsId, userId, id)) });
  const unavailable = ids.filter((_, index) => {
    const data = checks[index]?.data;
    return data && !canJoinChatContext(data, context);
  });
  return {
    unavailable,
    requiresProject: !!unavailable.length && !context.projectId && !context.squadId,
    failed: checks.some((check) => check.isError),
    blocked: !!unavailable.length || checks.some((check) => !check.isSuccess),
    retry: () => {
      for (const check of checks) if (check.isError) void check.refetch();
    },
  };
}

export function useChatScope(
  agentId: string | undefined,
  session?: ChatSession | null,
  enabled = true,
  choice?: ChatScopeChoice,
) {
  const wsId = useWorkspaceStore((s) => s.currentWorkspaceId);
  const userId = useAuthStore((s) => s.user?.id);
  const key = JSON.stringify([userId, wsId, agentId]);
  const saved = useChatScopeChoice();
  const draft = choice ?? saved;
  const active = !!(enabled && userId && wsId && agentId);
  const scope = useQuery({
    ...scopeOptions(wsId ?? "", userId ?? "", agentId ?? ""),
    enabled: active,
  });
  const projects = useQuery({ ...projectListOptions(wsId), enabled: active });
  const squads = useQuery({ ...squadListOptions(wsId), enabled: active });
  const loaded = active && scope.isSuccess && projects.isSuccess && squads.isSuccess;
  const squad = session ? session.squad_id : draft.key === key ? draft.squadId : null;
  const project = session ? session.project_id : draft.key === key ? draft.projectId : null;
  const result = resolveChatExecutionScope({
    projects: (projects.data ?? []).filter((p) => !p.archived_at),
    squads: (squads.data ?? []).filter((s) => !s.archived_at),
    scope: loaded ? scope.data : undefined,
    selectedSquadId: squad ?? null,
    bound: !!session,
  });
  const selection = selectChatExecutionContext(result, {
    projectId: project,
    squadId: squad,
    bound: !!session,
    loaded,
  });
  return {
    ...result,
    ...selection,
    key,
    loaded,
    failed: scope.isError || projects.isError || squads.isError,
    refresh: () => {
      void scope.refetch();
      void projects.refetch();
      void squads.refetch();
    },
  };
}
