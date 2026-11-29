"use client";

import { useMemo } from "react";
import { useQueries } from "@tanstack/react-query";
import { readSentDocumentReferences } from "@multica/core/chat";
import { issueTasksOptions } from "@multica/core/issues/queries";
import type { ChatMessage, ChatPendingTask } from "@multica/core/types";
import { useTaskPreviews } from "../../runtimes/components/mirror/task-preview-provider";

export function useChatTaskPreviews(workspaceId: string, sessionId: string | null, messages: readonly ChatMessage[], pending?: ChatPendingTask | null, title?: string | null) {
  const references = useMemo(() => {
    const linked = new Map<string, string>();
    for (const message of messages) {
      if (message.chat_session_id !== sessionId || message.role !== "user") continue;
      for (const reference of readSentDocumentReferences(message.content)) {
        if (reference.workspaceId === workspaceId && reference.resource.kind === "issue") {
          linked.set(reference.resource.id, reference.label);
        }
      }
    }
    return [...linked].slice(-16);
  }, [messages, sessionId, workspaceId]);
  const previewTasks = useQueries({
    queries: references.map(([id]) => ({ ...issueTasksOptions(id), refetchInterval: 5_000 })),
  }).flatMap((query, index) => (query.data ?? []).map((task) => ({
    ...task,
    issue_title: task.issue_title ?? references[index]?.[1],
  })));
  const own = pending?.task_id && pending.status === "running" ? [{ id: pending.task_id, status: pending.status, created_at: pending.created_at }] : [];
  useTaskPreviews(workspaceId, sessionId ? `chat:${sessionId}` : null, [...own, ...previewTasks], title ?? undefined);
}
