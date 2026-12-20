"use client";

import { useChatTabId } from "./chat-view-scope";
import { api } from "@multica/core/api";
import { useAuthStore } from "@multica/core/auth";
import { getCurrentWsId } from "@multica/core/platform";
import { loadChatRetryInput, retryChatDraft } from "@multica/core/chat/retry-draft";
import { useCallback, useRef } from "react";
import { toast } from "sonner";
import { useChatRunPolicyStore, useContinueChatTask } from "@multica/core/chat";
import type { ChatAutonomyPolicyOverride, ChatMessage } from "@multica/core/types";
import { useT } from "../../i18n";
import type { useChatController } from "./use-chat-controller";

type RunController = Pick<
  ReturnType<typeof useChatController>,
  "wsId" | "activeSessionId" | "messages" | "handleSend" | "enqueueLocalRestore"
> &
  Partial<Pick<ReturnType<typeof useChatController>, "accountId" | "activeProjectId" | "activeSquadId">> & {
    readonly activeAgent: { readonly id: string } | null | undefined;
  };

export function useChatRunControls(controller: RunController) {
  const { t } = useT("chat");
  const tabId = useChatTabId();
  const scope = JSON.stringify([
    controller.wsId,
    controller.activeSessionId,
    controller.activeAgent?.id,
    controller.accountId,
    controller.activeProjectId,
    controller.activeSquadId,
    tabId,
  ]);
  const autonomyPolicy = useChatRunPolicyStore((state) => state.policies[scope] ?? null);
  const setPolicy = useChatRunPolicyStore((state) => state.setPolicy);
  const consumePolicy = useChatRunPolicyStore((state) => state.consumePolicy);
  const continuation = useContinueChatTask(controller.wsId);
  const { handleSend: send, enqueueLocalRestore, wsId, activeSessionId } = controller;
  const pendingRetries = useRef(new Set<string>());
  const currentScope = useRef(scope);
  currentScope.current = scope;

  const setAutonomyPolicy = useCallback(
    (policy: ChatAutonomyPolicyOverride | null) => {
      setPolicy(scope, policy);
    },
    [scope, setPolicy],
  );

  const handleSend = useCallback(
    async (...args: Parameters<typeof send>) => {
      const accepted = await send(...args);
      if (accepted) consumePolicy(scope, autonomyPolicy);
      return accepted;
    },
    [send, scope, autonomyPolicy, consumePolicy],
  );

  const handleFailureAction = useCallback(
    async (message: ChatMessage, action: "retry" | "continue") => {
      switch (action) {
        case "retry": {
          const key = message.input_task_id ?? message.task_id;
          if (!key || !activeSessionId || pendingRetries.current.has(key)) return;
          const current = () => currentScope.current === scope && (!controller.accountId ||
            (useAuthStore.getState().user?.id === controller.accountId && getCurrentWsId() === wsId));
          pendingRetries.current.add(key);
          try {
            const original = await loadChatRetryInput(wsId, activeSessionId, message, (...args) =>
              api.getChatRetryInput(...args),
            );
            if (!current()) return;
            const draft = await retryChatDraft(wsId, activeSessionId, original, async (...args) => {
              if (!current()) throw new Error("Chat changed");
              return api.copyChatDraftAttachment(...args);
            });
            if (!current()) return;
            enqueueLocalRestore(draft);
          } catch {
            toast.error(t(($) => $.input.retry_restore_failed));
          } finally {
            pendingRetries.current.delete(key);
          }
          return;
        }
        case "continue": {
          if (!message.task_id) {
            toast.error(t(($) => $.input.send_failed_toast));
            return;
          }
          try {
            await continuation.mutateAsync({ sessionId: message.chat_session_id, taskId: message.task_id });
          } catch (error) {
            if (!(error instanceof Error)) throw error;
            toast.error(t(($) => $.input.send_failed_toast));
          }
          return;
        }
        default: {
          const unhandled: never = action;
          return unhandled;
        }
      }
    },
    [scope, enqueueLocalRestore, wsId, activeSessionId, continuation, controller.accountId, t],
  );

  return { autonomyPolicy, setAutonomyPolicy, handleSend, handleFailureAction };
}
