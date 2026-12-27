"use client";

import { chatDraftScope, chatViewId, useChatTabId } from "./chat-view-scope";
import { useEffect, useState, type ReactNode } from "react";
import { useDocModeStore, selectActiveDocument, documentDraftKey } from "@multica/core/chat";
import type { Agent, ChatSession } from "@multica/core/types";
import type { ChatMessageEnterTransition } from "./chat-message-list";
import { ChatConversationBody } from "./chat-conversation-body";
import { V1ChatFollowupStrip } from "./chat-automation-button";
import { CollapsibleSlot } from "./collapsible-slot";
import type { MentionItem } from "../../editor/extensions/mention-suggestion";
import { ChatWakeupStrip, useChatWakeups } from "./chat-wakeups";
import { ChatSessionHeader } from "./chat-session-header";
import { ChatWorkbench } from "./chat-workbench";
import { ChatResourceTabs } from "./chat-resource-tabs";
import { ChatMessageSearch } from "./chat-message-search";
import { ChatProjectPanel } from "./chat-project-panel";
import { DocModeSurface } from "./doc-mode-surface";
import { EmptyState } from "./chat-empty-state";
import { useChatRunControls } from "./use-chat-run-controls";
import { useChatReferences } from "./use-chat-references";
import { useChatMessageActions } from "./use-chat-message-actions";
import { useMessageSourceNavigation } from "./use-message-source-navigation";
import { useDocWorkingIndicator } from "./use-doc-working-indicator";
import { useChatTaskPreviews } from "./use-chat-task-previews";
import type { useChatController } from "./use-chat-controller";

export function ChatPageConversation({ controller: c, leading, onArchive, onOpenMeeting, onProjectChange, onStartNewChat, sourceMessageId, enterTransition, contextItems, v1Enabled }: {
  readonly contextItems: MentionItem[];
  readonly v1Enabled: boolean;
  readonly controller: ReturnType<typeof useChatController>;
  readonly leading?: ReactNode;
  readonly onArchive: (session: ChatSession) => void;
  readonly onOpenMeeting?: (meetingId: string) => void;
  readonly onProjectChange: (projectId: string | null) => void;
  readonly sourceMessageId?: string;
  readonly enterTransition?: ChatMessageEnterTransition | null;
  readonly onStartNewChat?: (agent: Agent) => void;
}) {
  const tabId = useChatTabId();
  const viewId = chatViewId(c.activeSessionId, tabId);
  const viewScope = chatDraftScope(c.wsId, c.activeSessionId, tabId);
  const wakeups = useChatWakeups(c.activeSessionId);
  const controls = useChatRunControls(c);
  useChatTaskPreviews(c.wsId, c.activeSessionId, c.messages, c.pendingTask, c.currentSession?.title);
  const messageActions = useChatMessageActions(c, onStartNewChat);
  const [searchTarget, setSearchTarget] = useState<{ sessionId: string; messageId: string; term: string } | null>(null);
  const openMessageReference = useMessageSourceNavigation(c.wsId, (session, messageId) => {
    c.handleSelectSession(session);
    useDocModeStore.getState().selectChat(chatViewId(session.id, tabId));
    setSearchTarget({ sessionId: session.id, messageId, term: "" });
  });
  const references = useChatReferences(c.wsId, c.activeSessionId, c.requestInputFocus, openMessageReference);
  useEffect(() => {
    if (!sourceMessageId || !c.activeSessionId) return;
    useDocModeStore.getState().selectChat(viewId);
    setSearchTarget({ sessionId: c.activeSessionId, messageId: sourceMessageId, term: "" });
  }, [sourceMessageId, c.activeSessionId, viewId]);
  const activeDoc = useDocModeStore(selectActiveDocument(viewId));
  useDocWorkingIndicator(viewId, c.pendingTask?.status === "running");
  const sessionKey = c.activeSessionId ?? "";
  const disabled = !!c.pendingTaskId || c.isSessionArchived || c.isAgentArchived ||
    c.isAgentAccessRevoked || !c.isAgentRuntimeBound || c.noAgent;

  const conversation = (
    <ChatConversationBody
      conversation={c.conversation}
      enterTransition={enterTransition}
      allowBodyFocusRedirect
      onNewChat={c.activeAgent && onStartNewChat ? () => onStartNewChat(c.activeAgent!) : undefined}
      inputContextItems={contextItems}
      inputProjects={c.projects}
      inputProjectId={c.activeProjectId}
      inputProjectContextUnsupported={c.projectContextUnsupported}
      onInputProjectChange={onProjectChange}
      inputIsProjectUpdating={c.isProjectUpdating}
      emptyState={<EmptyState agent={c.activeAgent} hasSessions={c.sessions.length > 0} onPickPrompt={c.sendConversationStarter} />}
      hideActiveWakeupCards
      beforeQueueSlot={
        <CollapsibleSlot slotKey="chat-wakeup-slot" visible={wakeups.some((wake) => wake.status === "active")}>
          {v1Enabled && c.activeSessionId
            ? <V1ChatFollowupStrip sessionId={c.activeSessionId} wakeups={wakeups} />
            : <ChatWakeupStrip sessionId={c.activeSessionId} wakeups={wakeups} />}
        </CollapsibleSlot>
      }
      messageOptions={{
        readingContext: c.activeSessionId ? { workspaceId: c.wsId, sessionId: c.activeSessionId } : undefined,
        onQuoteMessage: messageActions.onQuoteMessage,
        onStartDiscussion: messageActions.onStartDiscussion,
        referenceWorkspaceId: c.wsId,
        onOpenMessageReference: openMessageReference,
        onOpenDocumentReference: (reference) => useDocModeStore.getState().openDoc(viewId, reference.resource),
        searchMatch: searchTarget?.sessionId === c.activeSessionId ? searchTarget : undefined,
        onFailureAction: controls.handleFailureAction,
        failureActionsDisabled: disabled,
      }}
      inputOptions={{
        ...references.inputProps,
        squads: c.squads,
        squadId: c.activeSquadId,
        onSquadChange: c.handleSquadChange,
        scopeBlocked: c.scopeBlocked,
        workspaceScopeAllowed: c.workspaceScopeAllowed,
        allowProjectClear: c.allowProjectClear,
        groupMeeting: c.currentSession?.kind === "group",
        onOpenMeeting,
        autonomyPolicy: controls.autonomyPolicy,
        onAutonomyPolicyChange: controls.setAutonomyPolicy,
        onSend: controls.handleSend,
      }}
    />
  );

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col @container">
      {c.currentSession && <ChatSessionHeader session={c.currentSession} agent={c.activeAgent} onArchive={onArchive} leading={leading} />}
      <ChatWorkbench
        scope={viewScope}
        documentKey={activeDoc ? documentDraftKey(activeDoc) : null}
        selectedDocument={activeDoc}
        conversationTitle={c.currentSession?.title}
        actions={<ChatMessageSearch wsId={c.wsId} sessions={c.sessions} activeSessionId={c.activeSessionId} onSelect={(session, messageId, term) => {
          c.handleSelectSession(session);
          useDocModeStore.getState().selectChat(chatViewId(session.id, tabId));
          setSearchTarget({ sessionId: session.id, messageId, term });
        }} />}
        tabs={c.activeSessionId ? <ChatResourceTabs scope={viewScope} sessionId={viewId} /> : null}
        conversation={conversation}
        document={activeDoc ? <DocModeSurface key={`${activeDoc.kind}:${activeDoc.id}`} wsId={c.wsId} sessionId={sessionKey} onAddToChat={references.addReference} /> : null}
        files={(onCloseFiles) => <ChatProjectPanel onCloseFiles={onCloseFiles} wsId={c.wsId} sessionId={c.activeSessionId} session={c.currentSession} agents={c.agents} executionProjects={c.projects.map((project) => project.id)} onStartProjectChat={onProjectChange} />}
      />
      {messageActions.dialog}
    </div>
  );
}
