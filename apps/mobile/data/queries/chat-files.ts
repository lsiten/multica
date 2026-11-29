import { queryOptions } from "@tanstack/react-query";
import { api } from "@/data/api";
import type { ChatFilesScope } from "@/data/chat-files";

const chatFilesKey = (scope: ChatFilesScope) =>
  ["chat-files", scope.workspaceId, scope.userId, scope.sessionId, scope.projectId] as const;

export const chatFilesOptions = (scope: ChatFilesScope) =>
  queryOptions({
    queryKey: chatFilesKey(scope),
    queryFn: ({ signal }) => api.listChatFiles(scope, signal),
    gcTime: 0,
    retry: false,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
  });
