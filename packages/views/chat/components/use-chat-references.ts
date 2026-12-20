"use client";

import { chatDraftScope, chatViewId, useChatTabId } from "./chat-view-scope";
import {
  useChatReferenceDraftStore,
  EMPTY_CHAT_REFERENCES,
  useDocModeStore,
  type ChatReference,
  type DocumentReferenceInput,
  type SentMessageReference,
} from "@multica/core/chat";
import { createSafeId } from "@multica/core/utils";
import { useQueryClient } from "@tanstack/react-query";
import { projectListOptions } from "@multica/core/projects/queries";
import { useT } from "../../i18n";

export function useChatReferences(
  workspaceId: string,
  sessionId: string | null,
  onAdded?: () => void,
  onOpenMessage?: (reference: SentMessageReference) => void,
) {
  const { t } = useT("chat");
  const queryClient = useQueryClient();
  const tabId = useChatTabId();
  const scope = chatDraftScope(workspaceId, sessionId, tabId);
  const references = useChatReferenceDraftStore((state) => state.byScope[scope] ?? EMPTY_CHAT_REFERENCES);
  return {
    addReference: (input: DocumentReferenceInput) => {
      if (!sessionId) return;
      const title = input.resource.projectId
        ? queryClient
            .getQueryData(projectListOptions(workspaceId).queryKey)
            ?.projects.find((project) => project.id === input.resource.projectId)?.title
        : undefined;
      const name = input.resource.relativePath ?? input.resource.label ?? t(($) => $.doc_mode.issue);
      useChatReferenceDraftStore.getState().add(scope, {
        id: createSafeId(),
        label: title ? title + " / " + name : name,
        content: input.content,
        source: {
          workspaceId,
          resource: input.resource,
          revision: input.revision,
          contentRevision: input.contentRevision,
          state: input.state,
          extent: input.extent,
        },
      });
      onAdded?.();
    },
    inputProps: {
      references,
      onOpenReference: (reference: ChatReference) => {
        if (reference.messageSource?.workspaceId === workspaceId)
          onOpenMessage?.({ label: reference.label, ...reference.messageSource });
        if (reference.source && sessionId)
          useDocModeStore.getState().openDoc(chatViewId(sessionId, tabId), reference.source.resource);
      },
      onRestoreReferences: (items: ChatReference[]) => {
        for (const item of items)
          useChatReferenceDraftStore.getState().add(scope, { ...item, id: createSafeId() });
      },
      onRemoveReference: (id: string) => useChatReferenceDraftStore.getState().remove(scope, [id]),
      onReferencesConsumed: (ids: readonly string[]) => useChatReferenceDraftStore.getState().remove(scope, ids),
    },
  };
}
