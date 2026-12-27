"use client";

import { useQuery } from "@tanstack/react-query";
import { documentDraftKey, useDocModeStore } from "@multica/core/chat";
import { memberListOptions } from "@multica/core/workspace/queries";
import { useIssuePeekActions } from "../../issues/surface/peek-context";

/** Open the issue's own editor beside chat. Only the issue ID crosses into
 * the peek, never the chat transcript or a local version editor's contents. */
export function useChatIssueCollaboration(
  wsId: string,
  viewId: string,
  userId: string | undefined,
  enabled: boolean,
) {
  const peek = useIssuePeekActions();
  const available = enabled && !!wsId && !!viewId && !!userId && !!peek;
  const member = useQuery({
    ...memberListOptions(wsId),
    enabled: available,
    select: (members) => members.some((m) =>
      m.workspace_id === wsId && m.user_id === userId &&
      (m.role === "member" || m.role === "admin" || m.role === "owner"),
    ),
  });
  const drafts = useDocModeStore((s) => available ? s.draftsByDocument : undefined);
  const current = useDocModeStore((s) => available ? s.activeBySession[viewId] : undefined);
  if (!available || !peek || !member.data || member.isError || !drafts) return null;

  const hasDraft = (issueId: string) =>
    !!(current && drafts[documentDraftKey(current)]) || !!drafts[documentDraftKey({ kind: "issue", id: issueId })];

  return {
    hasDraft,
    open(issueId: string, trigger: HTMLElement) {
      if (hasDraft(issueId)) return;
      const origin = trigger.getBoundingClientRect();
      // Keep the document tab, but restore the composer instead of nesting
      // an issue editor, a document editor and the conversation on one screen.
      if (current) useDocModeStore.getState().selectChat(viewId);
      peek.open(issueId, { origin });
    },
  };
}
