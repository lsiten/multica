"use client";

import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { useQueries } from "@tanstack/react-query";
import { readSentDocumentReferences } from "@multica/core/chat";
import { ISSUE_REALTIME_FALLBACK_POLL_MS, issueTasksOptions } from "@multica/core/issues/queries";
import { useOptionalWS, type WSStatus } from "@multica/core/realtime";
import type { AgentTask, ChatMessage, ChatPendingTask } from "@multica/core/types";
import { useTaskPreviews } from "../../runtimes/components/mirror/task-preview-provider";

const PREVIEW_ISSUE_LIMIT = 16;
const subscribeNone = () => () => {};
const offline = (): WSStatus => "offline";
const runningTasks = (tasks: AgentTask[]) => tasks.filter((task) => task.status === "running");

export function useChatTaskPreviews(workspaceId: string, sessionId: string | null, messages: readonly ChatMessage[], pending?: ChatPendingTask | null, title?: string | null) {
  const references = useMemo(() => {
    const linked = new Map<string, string>();
    // Read newest first so a repeat mention refreshes both the title and rank.
    for (let i = messages.length - 1; i >= 0 && linked.size < PREVIEW_ISSUE_LIMIT; i--) {
      const message = messages[i]!;
      if (message.chat_session_id !== sessionId || message.role !== "user") continue;
      for (const reference of readSentDocumentReferences(message.content).reverse()) {
        const { resource } = reference;
        if (reference.workspaceId === workspaceId && resource.kind === "issue" && !linked.has(resource.id)) {
          linked.set(resource.id, reference.label);
          if (linked.size === PREVIEW_ISSUE_LIMIT) break;
        }
      }
    }
    return [...linked].reverse();
  }, [messages, sessionId, workspaceId]);

  const ws = useOptionalWS();
  const status = useSyncExternalStore(ws?.subscribeStatus ?? subscribeNone, ws?.getStatus ?? offline, offline);
  const issueQueries = useQueries({
    queries: references.map(([id]) => ({
      ...issueTasksOptions(id),
      select: runningTasks,
      refetchInterval: status === "connected" ? false : ISSUE_REALTIME_FALLBACK_POLL_MS,
    })),
  });

  // Task lifecycle events and reconnects invalidate these queries globally.
  // Initial connection alone needs a catch-up for events missed during startup.
  const previousStatus = useRef(status);
  useEffect(() => {
    const firstConnection = previousStatus.current === "connecting" && status === "connected";
    previousStatus.current = status;
    if (firstConnection) {
      for (const query of issueQueries) void query.refetch({ cancelRefetch: false });
    }
  }, [issueQueries, status]);

  const previewTasks = issueQueries.flatMap((query, index) => (query.data ?? []).map((task) => ({
    ...task,
    issue_title: task.issue_title ?? references[index]?.[1],
  })));
  const own = pending?.task_id && pending.status === "running" ? [{ id: pending.task_id, status: pending.status, created_at: pending.created_at }] : [];
  useTaskPreviews(workspaceId, sessionId ? `chat:${sessionId}` : null, [...own, ...previewTasks], title ?? undefined);
}
