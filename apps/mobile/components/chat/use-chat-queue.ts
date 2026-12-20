import { useCallback, useEffect, useRef, useState } from "react";
import { Alert } from "react-native";
import { useIsFocused } from "expo-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { ChatMessage } from "@multica/core/types";
import { loadChatRetryInput, retryChatDraft } from "@multica/core/chat/retry-draft";
import { api, ApiError } from "@/data/api";
import { confirmsChatQueueHead } from "@multica/core/chat/pending";
import { chatKeys } from "@/data/queries/chat";
import { useChatRestores } from "@/data/stores/chat-drafts-store";
import { currentSessionEpoch, sessionEpochChanged } from "@/data/session-epoch";
import { useT } from "@/lib/i18n";

export type QueueAction = "edit" | "remove" | "next" | "now" | "clear" | "stop";

export function useChatQueue(wsId: string | null, sessionId: string | null, visibleHead?: string) {
  const ws = wsId ?? "";
  const session = sessionId ?? "";
  const focused = useIsFocused();
  const { t } = useT("chat");
  const client = useQueryClient();
  const busy = useRef(false);
  const [working, setWorking] = useState(false);
  const applying = useChatRestores((s) => s.applied);
  const refresh = useCallback(() => {
    for (const queryKey of [
      chatKeys.messages(session),
      chatKeys.pendingTask(session),
      chatKeys.sessions(ws),
      chatKeys.restores(ws, session),
    ]) {
      void client.invalidateQueries({ queryKey });
    }
  }, [ws, session, client]);
  const restores = useQuery({
    queryKey: chatKeys.restores(ws, session),
    enabled: focused && !!ws && !!session,
    retry: false,
    refetchOnMount: "always",
    queryFn: ({ signal }) => api.listChatDraftRestores(ws, session, signal),
  });
  const consuming = useRef(new Set<string>());
  useEffect(() => {
    if (!focused || !ws || !session) return;
    const epoch = currentSessionEpoch();
    for (const item of restores.data ?? []) {
      if (applying[item.id]) {
        if (consuming.current.has(item.id)) continue;
        consuming.current.add(item.id);
        void api
          .consumeChatDraftRestore(ws, session, item.id)
          .then(async () => {
            if (sessionEpochChanged(epoch)) return;
            const queryKey = chatKeys.restores(ws, session);
            await client.cancelQueries({ queryKey });
            client.setQueryData<Awaited<ReturnType<typeof api.listChatDraftRestores>>>(queryKey, (old) =>
              old?.filter((row) => row.id !== item.id),
            );
            useChatRestores.getState().consumed(item.id);
          })
          .catch(() => {
            // The session ledger prevents offering the same restore twice.
            // Focus, reconnect, and the next cancellation retry the acknowledgement.
          })
          .finally(() => consuming.current.delete(item.id));
      } else {
        useChatRestores.getState().enqueue({
          id: "server-" + item.id,
          serverId: item.id,
          sessionId: session,
          content: item.content,
          attachments: item.attachments,
        });
      }
    }
  }, [ws, session, focused, restores.data, restores.dataUpdatedAt, applying, client]);

  const run = useCallback(
    async (action: QueueAction, task: string) => {
      if (busy.current || !ws || !session || !task) return;
      busy.current = true;
      setWorking(true);
      const epoch = currentSessionEpoch();
      const cancel = async (id: string, mode?: "edit" | "remove") => {
        const row = await api.cancelChatTask(ws, session, id, mode);
        // Queue edits always create a durable restore. Only the non-queued
        // stop path can return a draft without also adding it to that inbox.
        if (!mode && row?.restore_to_input && !sessionEpochChanged(epoch)) {
          useChatRestores.getState().enqueue({
            id: "local-" + row.message_id,
            sessionId: session,
            content: row.content,
            attachments: row.attachments,
          });
        }
      };
      try {
        if (action === "clear") await api.clearChatQueue(ws, session);
        else if (action === "next" || action === "now") {
          const receipt = await api.prioritizeChatMessage(ws, session, task);
          if (sessionEpochChanged(epoch)) return;
          if (action === "now") {
            if (!confirmsChatQueueHead(visibleHead, task, receipt.active_task_id)) {
              Alert.alert(t("queue.steer_unavailable_toast"));
              return;
            }
            await cancel(receipt.active_task_id);
          }
        } else await cancel(task, action === "stop" ? undefined : action);
      } catch (error) {
        if (!sessionEpochChanged(epoch)) {
          const stale =
            (action === "now" || action === "next") && error instanceof ApiError && error.status === 409;
          Alert.alert(t(stale ? "queue.steer_unavailable_toast" : "queue.action_failed_toast"));
        }
      } finally {
        busy.current = false;
        setWorking(false);
        if (!sessionEpochChanged(epoch)) refresh();
      }
    },
    [ws, session, refresh, t, visibleHead],
  );

  const action = (kind: QueueAction, id: string) => {
    const epoch = currentSessionEpoch();
    if (kind === "clear" || kind === "remove" || kind === "now") {
      Alert.alert(
        t(kind === "clear" ? "queue.clear" : kind === "now" ? "queue.steer" : "queue.remove"),
        undefined,
        [
          { text: t("collaboration:cancel"), style: "cancel" },
          {
            text: t("collaboration:confirm"),
            style: "destructive",
            onPress: () => {
              if (!sessionEpochChanged(epoch)) void run(kind, id);
            },
          },
        ],
      );
    } else void run(kind, id);
  };
  const retry = useCallback(
    async (message: ChatMessage) => {
      if (busy.current || !session || !ws) return;
      const epoch = currentSessionEpoch();
      busy.current = true;
      setWorking(true);
      try {
        const original = await loadChatRetryInput(ws, session, message, (...args) =>
          api.getChatRetryInput(...args),
        );
        if (sessionEpochChanged(epoch)) return;
        const draft = await retryChatDraft(ws, session, original, async (...args) => {
          if (sessionEpochChanged(epoch)) throw new Error("Account changed");
          return api.copyChatDraftAttachment(...args);
        });
        if (!sessionEpochChanged(epoch)) useChatRestores.getState().enqueue(draft);
      } catch {
        if (!sessionEpochChanged(epoch)) Alert.alert(t("alerts.not_sent"), t("queue.restore_failed"));
      } finally {
        busy.current = false;
        setWorking(false);
      }
    },
    [session, ws, t],
  );
  return { action, run, working, retry };
}
