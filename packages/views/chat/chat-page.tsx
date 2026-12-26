"use client";

import { chatDraftScope, useChatTabId } from "./components/chat-view-scope";
import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Bot, History, MessageSquare, Plus, Users } from "@multica/ui/icons";
import { toast } from "sonner";
import { Button } from "@multica/ui/components/ui/button";
import { IconButton } from "@multica/ui/components/common/icon-button";
import { useIsCompact } from "@multica/ui/hooks/use-mobile";
import { cn } from "@multica/ui/lib/utils";
import { useReducedMotion } from "@multica/core/appearance";
import { useRequiredWorkspaceSlug, useWorkspacePaths } from "@multica/core/paths";
import { getCurrentSlug } from "@multica/core/platform";
import { useChatStore, useChatReferenceDraftStore } from "@multica/core/chat";
import type { Agent, ChatSession } from "@multica/core/types";
import { ActorAvatar } from "../common/actor-avatar";
import { CollectionPageState } from "../layout/collection-page";
import { CollapsedNavTrigger, PageHeader } from "../layout/page-header";
import { PanelHeader } from "../layout/panel-nav";
import { useAppShell, useListColumnCollapsed } from "../layout/app-shell-context";
import { ListColumn } from "../layout/list-column";
import { WindowTitleBarProvider, useWindowTitleBar } from "../platform/window-title-bar";
import { useNavigation } from "../navigation";
import { useT } from "../i18n";
import { useChatContextItems } from "./components/use-chat-context-items";
import { IssuePeekHost } from "../issues/components/issue-peek";
import { ChatPeekScope } from "./components/chat-peek-scope";
import { ChatPageConversation } from "./components/chat-page-conversation";
import type { ChatMessageEnterTransition } from "./components/chat-message-list";
import { ChatThreadList } from "./components/chat-thread-list";
import { AgentPicker, NewChatButton } from "./components/new-chat-button";
import { useChatController } from "./components/use-chat-controller";
import { useChatSessionPrefetch } from "./components/use-chat-session-prefetch";
import { useRegisterCommandBarContext } from "../search/register-context";

/**
 * Chat tab — the first-class two-pane surface (thread list on the left,
 * conversation on the right), mirroring the Inbox page layout. Shares
 * workspace chat navigation with the floating overlay via `useChatController`
 * and shares the single-conversation engine & stage via `ChatConversationBody`.
 *
 * Selection is URL-addressable via `?session=<id>` so a thread can be
 * deep-linked, opened from a notification, and survive refresh. `?agent=<id>`
 * is the complementary one-shot deep link for a NEW chat.
 */
export function ChatPage() {
  const { t } = useT("chat");
  const { t: tIssues } = useT("issues");
  const { pathname, searchParams, push, replace } = useNavigation();
  const workspaceSlug = useRequiredWorkspaceSlug();
  const wsPaths = useWorkspacePaths();
  // App Router can retain this page after navigation. Once the URL belongs
  // to another route, this instance must stop reconciling shared chat state.
  // Also check the live workspace mirror in each effect: the incoming layout
  // can rehydrate the store before this page observes the destination URL.
  const isCurrentChatRoute = pathname === wsPaths.chat();
  const isCompact = useIsCompact();

  const isSurfaceActive = isCurrentChatRoute && getCurrentSlug() === workspaceSlug;
  const c = useChatController({
    isActive: isSurfaceActive,
  });
  const prefetchSession = useChatSessionPrefetch({
    wsId: c.wsId,
    sessions: c.sessions,
    activeSessionId: c.activeSessionId,
    isActive: isSurfaceActive,
  });
  const contextItems = useChatContextItems(c.wsId, isSurfaceActive);
  const reduceMotion = useReducedMotion();
  const urlSession = searchParams.get("session") || null;
  const urlAgent = searchParams.get("agent") || null;
  const urlProject = urlAgent ? searchParams.get("project") || null : null;
  const intentKey = JSON.stringify([urlAgent,urlProject]);
  const urlNew = searchParams.get("new") === "1";

  // "Composing a brand-new chat" — the user hit ⊕ but hasn't sent yet, so no
  // session exists. At compact widths this decides list-vs-conversation; on desktop the
  // conversation pane is always mounted so it only needs to reset itself once a
  // real session takes over.
  const tabId = useChatTabId();
  const [composingNew, setComposingNew] = useState(() => !urlSession && !!useChatReferenceDraftStore.getState().byScope[chatDraftScope(c.wsId, null, tabId)]?.length);
  useEffect(() => {
    // Only an explicit URL session ends compose mode. An older stored
    // selection is reconciled below and must not hide a restored draft.
    if (urlSession && useChatStore.getState().activeSessionId === urlSession) setComposingNew(false);
  }, [c.activeSessionId, urlSession]);

  const v1Enabled = useAppShell()?.v1Enabled ?? false;
  // Multica 1.0 opens Chat from many places (sidebar, shortcuts, command bar,
  // desktop menu). They all link to the bare page, which returns to the chat
  // this window had open last.
  const resumesLastChat = v1Enabled && !urlSession && !urlAgent && !urlNew;

  // URL → store: deep link, refresh, notification click, back/forward.
  useEffect(() => {
    if (!isCurrentChatRoute || getCurrentSlug() !== workspaceSlug) return;
    if (resumesLastChat) return;
    if (urlSession !== useChatStore.getState().activeSessionId) {
      c.setActiveSession(urlSession);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reconcile URL/route changes, not store updates
  }, [isCurrentChatRoute, workspaceSlug, urlSession]);

  // store → URL: thread selection, "new chat", sessions created by sending, and
  // the last chat when a bare link resumes it.
  useEffect(() => {
    if (!isCurrentChatRoute || getCurrentSlug() !== workspaceSlug) return;
    const live = useChatStore.getState().activeSessionId;
    const current = searchParams.get("session") || null;
    if (live !== current) {
      const base = wsPaths.chat();
      replace(live ? `${base}?session=${live}` : base);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- searchParams is a fresh object per render; urlSession tracks what matters
  }, [isCurrentChatRoute, workspaceSlug, c.activeSessionId, urlSession]);

  const listCollapsed = useListColumnCollapsed();
  // Under Multica 1.0 the shell's toggle folds the outer sidebar, so the thread
  // list has a toggle of its own.
  const [v1HistoryOpen, setV1HistoryOpen] = useState(true);
  const effectiveListCollapsed = v1Enabled ? !v1HistoryOpen : listCollapsed;
  const outerTitleBar = useWindowTitleBar();
  const detailTitleBar = useMemo(
    () => (outerTitleBar ? { leadingInset: null } : null),
    [outerTitleBar],
  );

  const consumedAgentIntent = useRef<string | null>(null);
  const supersedeAgentIntent = () => {
    if (urlAgent) consumedAgentIntent.current = intentKey;
  };

  const [sessionTransition, setSessionTransition] = useState<{
    sessionId: string | null;
    direction: ChatMessageEnterTransition;
  } | null>(null);
  const [prevActiveSessionId, setPrevActiveSessionId] = useState<string | null>(
    c.activeSessionId,
  );
  if (c.activeSessionId !== prevActiveSessionId) {
    setPrevActiveSessionId(c.activeSessionId);
    if (
      prevActiveSessionId !== null &&
      c.activeSessionId !== null &&
      sessionTransition?.sessionId !== c.activeSessionId
    ) {
      setSessionTransition({ sessionId: c.activeSessionId, direction: "fade" });
    }
  }
  const activeTransition: ChatMessageEnterTransition | null =
    sessionTransition?.sessionId === c.activeSessionId
      ? sessionTransition.direction
      : null;

  const handleSelect = (session: ChatSession) => {
    supersedeAgentIntent();
    if (session.id !== c.activeSessionId) {
      setSessionTransition({ sessionId: session.id, direction: "fade" });
    }
    c.handleSelectSession(session);
    setComposingNew(false);
  };

  // Single archive path for both entry points (thread-list row + conversation
  // header). When the archived chat is the one in view, move the pane off it:
  // on desktop advance to the next chat (Inbox-style); when compact drop back to
  // the list, which reads more naturally than being thrown into an unrelated
  // conversation full-screen. Archiving any other chat leaves the view put.
  const handleArchive = async (session: ChatSession) => {
    if (session.is_project_default || !(await c.archiveSession(session.id))) return;
    supersedeAgentIntent();
    if (session.id === c.activeSessionId) {
      if (isCompact) {
        setSessionTransition(null);
        c.setActiveSession(null);
        setComposingNew(false);
      } else {
        const result = c.advanceSelectionAfterArchive(session);
        if (result?.moved) {
          setSessionTransition({
            sessionId: result.targetSessionId,
            direction: result.direction ?? "fade",
          });
        }
      }
    }
  };

  const startNewChat = (agent: Agent | null, projectId?: string | null) => {
    // A manual ⊕ pick outranks a pending deep link; when called FROM the
    // intent effect the ref is already set to this param, so this is a no-op.
    supersedeAgentIntent();
    setSessionTransition(null);
    if (agent && projectId) c.handleStartNewChat(agent, projectId);
    else if (agent) c.handleStartNewChat(agent);
    else c.handleNewChat();
    setComposingNew(true);
  };

  const startNewGroupChat = async (agents: Agent[], title: string | undefined, context: {projectId:string|null;squadId:string|null}) => {
    supersedeAgentIntent();
    const [lead] = agents;
    return lead ? c.handleStartNewGroupChat(lead, agents, title, context) : false;
  };

  const changeProjectContext = (projectId: string | null) => {
    if (projectId === c.activeProjectId) return;
    c.handleProjectChange(projectId);
    if (!c.currentSession || projectId !== null) setComposingNew(true);
  };

  const commandBarHandlersRef = useRef({ handleArchive, changeProjectContext });
  useEffect(() => {
    commandBarHandlersRef.current = { handleArchive, changeProjectContext };
  });
  const commandBarSession = c.currentSession ?? null;
  useRegisterCommandBarContext(
    useMemo(
      () =>
        commandBarSession
          ? {
              kind: "chat",
              session: commandBarSession,
              archive: (session: ChatSession) => commandBarHandlersRef.current.handleArchive(session),
              changeProject: (projectId: string | null) =>
                commandBarHandlersRef.current.changeProjectContext(projectId),
            }
          : null,
      [commandBarSession],
    ),
  );

  // URL → new chat: `?new=1` one-shot deep link (used by shortcuts, command
  // palette, and desktop menus under Multica 1.0 to land straight in the composer).
  useEffect(() => {
    if (!isCurrentChatRoute || getCurrentSlug() !== workspaceSlug) return;
    if (!urlNew) return;
    startNewChat(null);
    replace(wsPaths.chat());
    // eslint-disable-next-line react-hooks/exhaustive-deps -- consume the one-shot ?new=1 intent once per URL change
  }, [isCurrentChatRoute, workspaceSlug, urlNew]);

  // URL → new chat: `?agent=<id>` one-shot deep link.
  useEffect(() => {
    if (!isCurrentChatRoute || getCurrentSlug() !== workspaceSlug) return;
    if (!urlAgent) {
      consumedAgentIntent.current = null;
      return;
    }
    if (consumedAgentIntent.current === intentKey) return;
    const agent = c.availableAgents.find((a) => a.id === urlAgent);
    if (agent) {
      consumedAgentIntent.current = intentKey;
      startNewChat(agent, urlProject);
      replace(wsPaths.chat());
      return;
    }
    if (c.agentsSettled) {
      consumedAgentIntent.current = intentKey;
      toast.error(t(($) => $.page.agent_link_no_access));
      replace(wsPaths.chat());
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- consume when the URL param or the resolving agent list changes
  }, [isCurrentChatRoute, workspaceSlug, urlAgent, urlProject, intentKey, c.availableAgents, c.agentsSettled]);

  const newChatButton = (
    <NewChatButton
      agents={c.availableAgents}
      userId={c.user?.id}
      onStart={startNewChat}
      side="bottom"
    />
  );

  const newGroupChatButton = (
    <AgentPicker
      agents={c.availableAgents}
      userId={c.user?.id}
      onSelect={() => undefined}
      onSelectMany={startNewGroupChat}
      groupCatalog={c.groupCatalog}
      multiSelect
      side="bottom"
      align="start"
      triggerRender={
        <Button
          variant="ghost"
          size="icon-sm"
          className="rounded-md text-muted-foreground"
          aria-label={t(($) => $.window.new_group_chat_tooltip)}
        />
      }
      trigger={<Users />}
    />
  );

  const listHeader = (
    <PanelHeader as="h1" title={t(($) => $.page.title)} leading={<CollapsedNavTrigger />}>
      {newChatButton}
      {newGroupChatButton}
    </PanelHeader>
  );

  const listBody = (
    <div className="min-h-0 flex-1 px-2 py-1">
      <ChatThreadList
        sessions={c.sessions}
        agents={c.agents}
        agentsLoading={c.agentsLoading}
        activeSessionId={c.activeSessionId}
        onSelectSession={handleSelect}
        onArchive={handleArchive}
        onPrefetchSession={prefetchSession}
      />
    </div>
  );

  const compactConversation = isCompact && (!!c.activeSessionId || composingNew);
  const noAgentPage = c.noAgent && c.sessions.length === 0;
  const noAgentState = (
    <CollectionPageState
      icon={Bot}
      title={t(($) => $.page.no_agent_title)}
      description={t(($) => $.page.no_agent_description)}
      actions={
        <Button size="sm" onClick={() => push(wsPaths.newAgent())}>
          <Plus aria-hidden="true" />
          {t(($) => $.page.no_agent_action)}
        </Button>
      }
    />
  );
  const backToList = () => {
    setSessionTransition(null);
    c.setActiveSession(null);
    setComposingNew(false);
  };

  const v1HistoryToggle = v1Enabled ? (
    <IconButton
      label={t(($) => $.page.title)}
      tooltipSide="bottom"
      aria-expanded={v1HistoryOpen}
      data-slot="v1-chat-history-toggle"
      variant={v1HistoryOpen ? "secondary" : "ghost"}
      className="text-muted-foreground"
      onClick={() => setV1HistoryOpen((open) => !open)}
    >
      <History className="h-4 w-4" />
    </IconButton>
  ) : null;

  const conversation = (
    <ChatPageConversation
      contextItems={contextItems}
      v1Enabled={v1Enabled}
      controller={c}
      enterTransition={activeTransition}
      onStartNewChat={startNewChat}
      sourceMessageId={urlSession === c.activeSessionId ? searchParams.get("message") ?? undefined : undefined}
      onArchive={handleArchive}
      onProjectChange={changeProjectContext}
      onOpenMeeting={(id) => push(wsPaths.meetingDetail(id))}
      leading={
            compactConversation ? (
              <IconButton
                label={t(($) => $.page.title)}
                tooltipSide="bottom"
                className="text-muted-foreground"
                onClick={backToList}
              >
                <ArrowLeft />
              </IconButton>
            ) : v1Enabled ? (
              <div className="flex items-center gap-1">
                {effectiveListCollapsed ? <CollapsedNavTrigger /> : null}
                {v1HistoryToggle}
              </div>
            ) : effectiveListCollapsed ? (
              <CollapsedNavTrigger />
            ) : undefined
      }
    />
  );

  // Shift+Click on an issue mention, or Preview on its hover card, opens the
  // issue beside the conversation; the conversation narrows so both stay
  // whole. On a phone there is no room for two columns, so it becomes a flush
  // overlay drawer instead.
  const conversationWithPeek = (
    <IssuePeekHost
      scopeLabel={tIssues(($) => $.peek.conversation_scope)}
      scopeIcon={<MessageSquare className="size-3 shrink-0" aria-hidden="true" />}
    >
      <ChatPeekScope sessionId={c.activeSessionId} messages={c.messages} />
      {conversation}
    </IssuePeekHost>
  );

  // -- Compact: list / conversation toggle -----------------------------------
  if (isCompact) {
    if (compactConversation) {
      return (
        <div className="flex flex-1 flex-col min-h-0">
          {!c.currentSession && (
            <div className="flex h-12 shrink-0 items-center px-2">
              <Button
                variant="ghost"
                size="sm"
                onClick={backToList}
                className="gap-1.5 text-muted-foreground"
              >
                <ArrowLeft className="h-4 w-4" />
                {t(($) => $.page.title)}
              </Button>
            </div>
          )}
          {conversationWithPeek}
        </div>
      );
    }
    return (
      <div className="flex flex-1 flex-col min-h-0">
        {listHeader}
        {noAgentPage ? (
          noAgentState
        ) : (
          <div className="flex min-h-0 flex-1 flex-col">{listBody}</div>
        )}
      </div>
    );
  }

  // -- Desktop: list column + conversation -----------------------------------
  const hasTarget = !!c.activeSessionId || composingNew;
  const conversationStage = (
    <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col">
      {effectiveListCollapsed && !c.currentSession ? (
        <PageHeader
          leading={
            v1Enabled ? (
              <div className="flex items-center gap-1">
                <CollapsedNavTrigger />
                {v1HistoryToggle}
              </div>
            ) : undefined
          }
        >
          {v1Enabled && c.activeAgent ? (
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <ActorAvatar
                actorType="agent"
                actorId={c.activeAgent.id}
                size="sm"
                profileLink={false}
                showStatusDot
              />
              <span className="truncate text-body font-medium text-foreground">
                {c.activeAgent.name}
              </span>
            </div>
          ) : (
            <div className="flex-1" />
          )}
          {newChatButton}
        </PageHeader>
      ) : null}
      {hasTarget ? (
        conversationWithPeek
      ) : noAgentPage ? (
        noAgentState
      ) : (
        <div
          className={cn(
            "flex min-h-0 flex-1 flex-col items-center justify-center gap-3 text-muted-foreground",
            activeTransition && !reduceMotion && "animate-chat-enter-fade",
          )}
        >
          <MessageSquare className="h-10 w-10 text-faint-foreground" />
          <p className="text-body">{t(($) => $.page.select_prompt)}</p>
        </div>
      )}
    </div>
  );

  return (
    <div className="flex min-h-0 flex-1">
      <ListColumn
        collapsed={effectiveListCollapsed}
        width={v1Enabled ? "chat" : "list"}
        onToggle={v1Enabled ? () => setV1HistoryOpen((open) => !open) : undefined}
      >
        {listHeader}
        <div className="flex min-h-0 flex-1 flex-col">{listBody}</div>
      </ListColumn>
      {v1Enabled && !effectiveListCollapsed ? (
        <WindowTitleBarProvider value={detailTitleBar}>
          {conversationStage}
        </WindowTitleBarProvider>
      ) : (
        conversationStage
      )}
    </div>
  );
}
