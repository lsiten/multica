"use client";

import { useCallback, useEffect, useRef } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useWorkspaceId } from "@multica/core/hooks";
import { toast } from "sonner";
import { useAuthStore } from "@multica/core/auth";
import { getCurrentWsId } from "@multica/core/platform";
import { agentListOptions, memberListOptions, squadListOptions } from "@multica/core/workspace/queries";
import { projectListOptions } from "@multica/core/projects/queries";
import { canAssignAgent } from "../../issues/components/pickers/assignee-picker";
import { useWorkspaceAgentAvailability } from "@multica/core/agents";
import {
  chatExecutionScopeOptions,
  chatSessionsOptions,
  chatKeys,
  sortChatSessions,
} from "@multica/core/chat/queries";
import {
  useCreateChatSession,
  useCreateGroupChatSession,
  useMarkChatSessionRead,
  useSetChatSessionProject,
  useSetChatSessionArchived,
} from "@multica/core/chat/mutations";
import { useChatStore } from "@multica/core/chat";
import { refetchChatSessionsAfterCommit } from "@multica/core/chat/session-list";
import { useChatProjectContextSupport } from "./use-chat-project-context-support";
import {
  seedAcceptedPendingTask,
  useChatConversationCore,
  useChatSessionMessages,
  type SendAcceptedContext,
} from "./use-chat-conversation";
import {
  V1_SIDEBAR_AGENTS_ENABLED,
  agentEntryKey,
  resolveV1SidebarAgents,
  useV1SidebarActions,
  useV1SidebarPrefs,
} from "@multica/core/navigation";
import { useAppShell } from "../../layout/app-shell-context";
import { createLogger } from "@multica/core/logger";
import type { AgentPresenceDetail } from "@multica/core/agents";
import type { Agent, ChatPendingTask, Squad } from "@multica/core/types";
import { resolveChatExecutionScope, selectChatExecutionContext } from "@multica/core/chat/execution-scope";
import { useT } from "../../i18n";

const uiLogger = createLogger("chat.ui");
const EMPTY_SQUADS: Squad[] = [];
const EMPTY_PRESENCE_MAP: ReadonlyMap<string, AgentPresenceDetail> = new Map();

export { seedAcceptedPendingTask };

/**
 * After a send resolves: is the user still composing to the target they sent
 * from? Decides whether to scrub the composer and open the sent session, or
 * treat the send as fire-and-forget (the reply surfaces as unread instead).
 *
 * Within one workspace the session alone answers this. The new-chat
 * composer is ONE box per workspace (see DRAFT_NEW_SESSION), so moving the
 * agent picker re-points where the next send goes without moving the view or
 * the draft slot — that is not "navigating away" (MUL-4864). Counting it as
 * such would leave a completed send's text sitting in the composer, primed to
 * be sent a second time to the agent just picked.
 */
export function isStillOnComposeTarget(
  liveActiveSessionId: string | null,
  sentFromSessionId: string | null,
): boolean {
  return liveActiveSessionId === sentFromSessionId;
}

/**
 * Decide what a project-context change should do, given the open session.
 *
 *  - `awaitSession`: an active session id is set but its row has not loaded
 *    yet. Bail so a persisted selection resolving before its sessions query
 *    cannot misfile a project change into the new-chat draft.
 *  - `detachCurrent`: removing context from the open session — safe in place,
 *    it only changes what future turns receive.
 *  - `startFreshChat`: switching to a DIFFERENT project. A fresh chat is
 *    started so the old project's provider memory / reused workdir cannot
 *    bleed in. It must stay bound to the agent whose session we are leaving
 *    (`agentId`): clearing the active session otherwise drops selection back
 *    to the stored `selectedAgentId`, which can be a stale preference for a
 *    different agent, sending the lazily-created session to the wrong agent.
 *  - `setDraftProject`: no open session, so this only adjusts the new-chat
 *    draft's project.
 */
export type ProjectContextChange =
  | { kind: "awaitSession" }
  | { kind: "detachCurrent"; sessionId: string }
  | { kind: "startFreshChat"; agentId: string; projectId: string }
  | { kind: "setDraftProject"; projectId: string | null };

export type ChatArchiveAdvanceDirection = "next" | "prev";

export type ChatArchiveAdvanceResult =
  | { moved: false }
  | { moved: true; targetSessionId: string; direction: ChatArchiveAdvanceDirection }
  | { moved: true; targetSessionId: null; direction: null };

export function planProjectContextChange(input: {
  targetProjectId: string | null;
  activeSessionId: string | null;
  currentSession: { id: string; agent_id: string } | null;
}): ProjectContextChange {
  if (input.activeSessionId) {
    if (!input.currentSession) return { kind: "awaitSession" };
    if (input.targetProjectId === null) {
      return { kind: "detachCurrent", sessionId: input.currentSession.id };
    }
    return {
      kind: "startFreshChat",
      agentId: input.currentSession.agent_id,
      projectId: input.targetProjectId,
    };
  }
  return { kind: "setDraftProject", projectId: input.targetProjectId };
}

// True when a session has an in-flight pending task in the cache — the signal
// of a just-created (or actively-sending) session still awaiting server
// confirmation, before the sessions-list refetch includes it. `handleSend`
// seeds this task from the server response the instant the send is accepted, so
// it is populated before `setActiveSession` publishes the new session.
// Deliberately NOT "has cached messages": a session deleted elsewhere can still
// have real cached history, which must not exempt it from the stale-session
// self-heal.
export function hasInFlightPendingTask(
  qc: ReturnType<typeof useQueryClient>,
  sessionId: string,
): boolean {
  const pending = qc.getQueryData<ChatPendingTask>(chatKeys.pendingTask(sessionId));
  return Boolean(pending?.task_id);
}

/**
 * Multi-session workspace navigation layer WITHOUT a `messagesPage` infinite
 * query observer — used directly by floating `ChatWindow` (whose animated
 * `ChatWindowMessages` owns the sole message observer while open and releases
 * it on close) and composed with `useChatSessionMessages` by `useChatController`.
 */
export function useChatWorkspaceController(opts?: {
  isActive?: boolean;
}) {
  const isActive = opts?.isActive ?? true;
  const wsId = useWorkspaceId();
  const { t } = useT("chat");
  const qc = useQueryClient();
  const activeSessionId = useChatStore((s) => s.activeSessionId);
  const selectedAgentId = useChatStore((s) => s.selectedAgentId);
  const selectedProjectId = useChatStore((s) => s.selectedProjectId);
  const selectedSquadId = useChatStore((s) => s.selectedSquadId);
  const setActiveSession = useChatStore((s) => s.setActiveSession);
  const setSelectedAgentId = useChatStore((s) => s.setSelectedAgentId);
  const setSelectedProjectId = useChatStore((s) => s.setSelectedProjectId);
  const setSelectedSquadId = useChatStore((s) => s.setSelectedSquadId);
  const user = useAuthStore((s) => s.user);
  const shell = useAppShell();
  const addsAgentToSidebar = V1_SIDEBAR_AGENTS_ENABLED && Boolean(shell?.v1Enabled);
  const v1SidebarPrefs = useV1SidebarPrefs(wsId, { enabled: addsAgentToSidebar });
  const v1SidebarActions = useV1SidebarActions(wsId, { enabled: addsAgentToSidebar });
  const { data: agents = [], isSuccess: agentsLoaded, isLoading: agentsLoading } = useQuery(
    agentListOptions(wsId),
  );
  const { data: members = [], isSuccess: membersLoaded } = useQuery(
    memberListOptions(wsId),
  );
  const {
    data: sessions = [],
    isSuccess: sessionsLoaded,
    isLoading: sessionsLoading,
    isError: sessionsError,
    refetch: refetchSessions,
  } = useQuery(
    chatSessionsOptions(wsId),
  );
  const projectQuery = useQuery(projectListOptions(wsId));
  const squadQuery = useQuery(squadListOptions(wsId));
  const { data: projects = [], isSuccess: projectsLoaded } = projectQuery;
  const { data: squads = [], isSuccess: squadsLoaded } = squadQuery;

  const currentSession = activeSessionId
    ? sessions.find((s) => s.id === activeSessionId)
    : null;
  const isSessionArchived = currentSession?.status === "archived";
  const candidateProjectId = currentSession
    ? currentSession.project_id ?? null
    : selectedProjectId;
  const candidateSquadId = currentSession
    ? currentSession.squad_id ?? null
    : selectedSquadId;

  // Losing a project or squad must not silently redirect an unsent draft.
  // Keep the original IDs until the user explicitly chooses another scope.
  const resetDraftScope = () => {
    if (activeSessionId || getCurrentWsId() !== wsId) return;
    setSelectedProjectId(null);
    setSelectedSquadId(null);
  };

  const createSession = useCreateChatSession();
  const createGroupSession = useCreateGroupChatSession();
  const markRead = useMarkChatSessionRead();
  const setSessionProject = useSetChatSessionProject();
  const setArchived = useSetChatSessionArchived();

  const currentMember = members.find((m) => m.user_id === user?.id);
  const memberRole = currentMember?.role;
  const availableAgents = agents.filter(
    (a) => !a.archived_at && canAssignAgent(a, user?.id, memberRole),
  );
  const agentsSettled = agentsLoaded && membersLoaded;

  const sessionAgent = currentSession
    ? agents.find((a) => a.id === currentSession.agent_id) ?? null
    : null;

  // A session still loading, or one whose agent disappeared, must not expose
  // a different agent's runtime as the destination for a voice recording.
  const activeAgent = activeSessionId ? sessionAgent
    : selectedAgentId ? availableAgents.find((a) => a.id === selectedAgentId) ?? null
    : availableAgents[0] ?? null;
  const accountId = user?.id ?? "";
  const scopeOptions = chatExecutionScopeOptions(wsId, accountId, activeAgent?.id ?? "");
  const scopeQuery = useQuery({
    ...scopeOptions,
    enabled: isActive && scopeOptions.enabled && !activeAgent?.archived_at &&
      !!activeAgent && canAssignAgent(activeAgent, user?.id, memberRole),
  });
  const executionScopeLoaded = !!activeAgent && projectsLoaded && squadsLoaded && scopeQuery.isSuccess;
  const scopeFailed = projectQuery.isError || squadQuery.isError || scopeQuery.isError;
  const executionScope = resolveChatExecutionScope({
    projects,
    squads,
    scope: executionScopeLoaded ? scopeQuery.data : undefined,
    bound: !!currentSession,
    selectedSquadId: candidateSquadId,
  });
  const { availableProjects, availableSquads, workspaceScopeAllowed } = executionScope;
  const {
    projectId: activeProjectId, squadId: activeSquadId, invalid: invalidScope,
    missing: needsScopeChoice, blocked: scopeBlocked,
  } = selectChatExecutionContext(executionScope, {
    projectId: candidateProjectId, squadId: candidateSquadId,
    bound: !!currentSession, loaded: executionScopeLoaded,
  });
  const retryScope = () => {
    void scopeQuery.refetch();
    if (projectQuery.isError) void projectQuery.refetch();
    if (squadQuery.isError) void squadQuery.refetch();
  };
  const slashSkillAgent = activeSessionId
    ? sessionAgent &&
      !sessionAgent.archived_at &&
      canAssignAgent(sessionAgent, user?.id, memberRole)
      ? sessionAgent
      : null
    : activeAgent;

  const agentAvailability = useWorkspaceAgentAvailability();
  const noAgent = agentAvailability === "none";

  const projectContextSupport = useChatProjectContextSupport(wsId, activeAgent);

  const currentHasUnread =
    sessions.find((s) => s.id === activeSessionId)?.has_unread ?? false;

  const sessionPromiseRef = useRef<{ key: string; promise: Promise<string> } | null>(null);
  const ensureSession = useCallback(
    async (): Promise<string | null> => {
      // Trust the current session id only when it's real: present in the
      // loaded list, or a just-created one still awaiting the list refetch
      // (has an optimistic write). A dangling id (deleted / no access) must not
      // be treated as an existing session — fall through and create a fresh one
      // so the message lands somewhere instead of POSTing into a 404.
      if (
        activeSessionId &&
        (!sessionsLoaded ||
          sessions.some((s) => s.id === activeSessionId) ||
          hasInFlightPendingTask(qc, activeSessionId))
      ) {
        return activeSessionId;
      }
      if (!activeAgent) return null;
      const key = JSON.stringify([wsId, activeAgent.id, activeProjectId, activeSquadId]);
      if (sessionPromiseRef.current?.key === key) return sessionPromiseRef.current.promise;

    const promise = createSession
      .mutateAsync({
        workspaceId: wsId,
        agent_id: activeAgent.id,
        project_id: activeProjectId,
        squad_id: activeSquadId,
      }).then((session) => session.id);
      sessionPromiseRef.current = { key, promise };
      try {
        return await promise;
      } finally {
        // A retained controller may already be creating a different session.
        if (sessionPromiseRef.current?.promise === promise) sessionPromiseRef.current = null;
      }
    },
    [
      wsId,
      activeSessionId,
      activeAgent,
      activeProjectId,
      activeSquadId,
      createSession,
      sessions,
      sessionsLoaded,
      qc,
    ],
  );

  // Self-heal a dangling `activeSessionId` once the sessions list settles.
  useEffect(() => {
    if (getCurrentWsId() !== wsId) return;
    if (!activeSessionId || !sessionsLoaded) return;
    if (sessions.some((s) => s.id === activeSessionId)) return;
    if (hasInFlightPendingTask(qc, activeSessionId)) return;
    uiLogger.info("clearing dangling activeSessionId", { sessionId: activeSessionId });
    setActiveSession(null);
  }, [wsId, activeSessionId, sessionsLoaded, sessions, qc, setActiveSession]);

  const onSendAccepted = useCallback(
    ({
      sessionId,
      sentFromSessionId,
      agentId,
      stillInSourceWorkspace,
      commitInput,
    }: SendAcceptedContext) => {
      const isNewSession = sessionId !== sentFromSessionId;
      if (isNewSession) {
        void refetchChatSessionsAfterCommit(qc, chatKeys.sessions(wsId));
      }
      if (isNewSession && addsAgentToSidebar && memberRole !== "guest" && agentId) {
        const targetAgent = agents.find((a) => a.id === agentId);
        if (targetAgent && !targetAgent.archived_at) {
          const cachedSquads =
            qc.getQueryData<Squad[]>(["workspaces", wsId, "squads"]) ?? EMPTY_SQUADS;
          const { visible } = resolveV1SidebarAgents({
            agents,
            squads: cachedSquads,
            sessions,
            byAgent: EMPTY_PRESENCE_MAP,
            activeKey: null,
            userId: user?.id,
            prefs: v1SidebarPrefs,
          });
          const key = agentEntryKey(agentId);
          if (!visible.some((entry) => entry.key === key)) {
            v1SidebarActions.addAgent(
              key,
              visible.map((entry) => entry.key),
            );
          }
        }
      }
      if (stillInSourceWorkspace) {
        const live = useChatStore.getState();
        const stillOnSourceSession = isStillOnComposeTarget(
          live.activeSessionId,
          sentFromSessionId,
        );
        if (stillOnSourceSession) {
          setActiveSession(sessionId);
        }
        commitInput?.({ extraDraftKeys: [sessionId], clearEditor: stillOnSourceSession });
      }
    },
    [
      agents,
      memberRole,
      qc,
      sessions,
      setActiveSession,
      user?.id,
      addsAgentToSidebar,
      v1SidebarActions,
      v1SidebarPrefs,
      wsId,
    ],
  );

  const isStillActiveForRead = useCallback(
    (sessionId: string) => useChatStore.getState().activeSessionId === sessionId,
    [],
  );

  const conversation = useChatConversationCore({
    sessionId: activeSessionId,
    agent: activeAgent,
    slashSkillAgent,
    memberRole,
    isActive,
    isReadOnly: isSessionArchived,
    sendBlocked: scopeBlocked || setSessionProject.isPending || (!!activeSessionId && !currentSession),
    newSessionScope: JSON.stringify([accountId, activeAgent?.id, activeProjectId, activeSquadId]),
    expectedContext: activeAgent ? {
      agent_id: activeAgent.id,
      project_id: activeProjectId,
      squad_id: activeSquadId,
      runtime_id: activeAgent.runtime_id ?? null,
    } : undefined,
    noAgent,
    ensureSession,
    onSendAccepted,
    hasUnread: currentHasUnread,
    isStillActiveForRead,
  });

  const { pendingTaskId, requestInputFocus } = conversation;

  const handleNewChat = useCallback(() => {
    uiLogger.info("newChat", {
      previousSessionId: activeSessionId,
      previousPendingTask: pendingTaskId,
    });
    // Read through the moment the user leaves the conversation. A running
    // assistant may have appended messages after the initial open read; those
    // messages were visible here and must not reappear as a badge after the
    // user switches to a new chat.
    if (activeSessionId) markRead.mutate(activeSessionId);
    // A fresh chat has no project unless the user explicitly chooses one.
    // The open session's project is server-owned history, not a default for
    // the next session.
    setSelectedProjectId(null);
    setSelectedSquadId(null);
    setActiveSession(null);
    requestInputFocus();
  }, [
    activeSessionId,
    pendingTaskId,
    setSelectedProjectId,
    setSelectedSquadId,
    setActiveSession,
    markRead,
    requestInputFocus,
  ]);

  const handleStartNewChat = useCallback(
    (agent: Agent, projectId: string | null = null) => {
      uiLogger.info("startNewChat", {
        agentId: agent.id,
        previousSessionId: activeSessionId,
      });
      if (activeSessionId) markRead.mutate(activeSessionId);
      setSelectedAgentId(agent.id);
      setSelectedProjectId(projectId);
      setSelectedSquadId(null);
      setActiveSession(null);
      requestInputFocus();
    },
    [
      activeSessionId,
      setSelectedAgentId,
      setSelectedProjectId,
      setSelectedSquadId,
      setActiveSession,
      markRead,
      requestInputFocus,
    ],
  );

  const handleSelectAgent = useCallback(
    (agent: Agent) => {
      if (activeAgent && agent.id === activeAgent.id) return;
      uiLogger.info("selectAgent", {
        from: selectedAgentId,
        to: agent.id,
        previousSessionId: activeSessionId,
      });
      setSelectedAgentId(agent.id);
      setSelectedProjectId(currentSession ? null : activeProjectId);
      setSelectedSquadId(null);
      setActiveSession(null);
      requestInputFocus();
    },
    [
      activeAgent,
      selectedAgentId,
      activeSessionId,
      activeProjectId,
      currentSession,
      setSelectedAgentId,
      setSelectedProjectId,
      setSelectedSquadId,
      setActiveSession,
      requestInputFocus,
    ],
  );

  const handleSelectSession = useCallback(
    (session: { id: string; agent_id: string; project_id?: string | null }) => {
      if (activeSessionId && activeSessionId !== session.id) {
        markRead.mutate(activeSessionId);
      }
      // Sessions are bound 1:1 to an agent — picking a session from a
      // different agent implicitly switches the agent too.
      if (activeAgent && session.agent_id !== activeAgent.id) {
        uiLogger.info("selectSession (cross-agent)", {
          from: activeAgent.id,
          toAgent: session.agent_id,
          toSession: session.id,
        });
        setSelectedAgentId(session.agent_id);
      }
      // A direct user selection is an explicit read action. Clear the badge
      // immediately instead of waiting for the deferred foreground effect;
      // that effect remains for deep links and replies arriving while open.
      if (sessions.find((item) => item.id === session.id)?.has_unread) {
        markRead.mutate(session.id);
      }
      setActiveSession(session.id);
    },
    [activeAgent, activeSessionId, markRead, sessions, setSelectedAgentId, setActiveSession],
  );

  // Starts a manually-created group chat bound to the picked agent and opens it.
  // Unlike handleStartNewChat (which only sets the agent and lets the first
  // message lazily create a direct session), a group chat is created explicitly
  // here so the caller can open it immediately. project_id is optional so the
  // group may be standalone; requested participants (if any) are added alongside
  // the creator by the server.
  const handleStartNewGroupChat = useCallback(
    async (agent: Agent, selectedAgents: Agent[], title: string | undefined,
           context: {projectId:string|null; squadId:string|null}) => {
      const current = () => getCurrentWsId() === wsId && useAuthStore.getState().user?.id === accountId;
      if (!current()) return false;
      let scope;
      try {
        scope = await qc.fetchQuery(chatExecutionScopeOptions(wsId, accountId, agent.id));
      } catch {
        toast.error(t(($) => $.input.scope_unavailable));
        return false;
      }
      if (!current()) return false;
      const choices = resolveChatExecutionScope({ projects, squads, scope, selectedSquadId: context.squadId });
      const target = selectChatExecutionContext(choices, { ...context, bound:false, loaded: projectsLoaded && squadsLoaded });
      if (target.blocked || target.projectId !== context.projectId || target.squadId !== context.squadId) {
        toast.error(t(($) => $.input.scope_changed));
        return false;
      }
      const participants = selectedAgents.filter((candidate) => candidate.id !== agent.id)
        .map((candidate) => ({ member_type:"agent" as const, member_id:candidate.id }));
      try {
        const session = await createGroupSession.mutateAsync({
          agent_id:agent.id, title, project_id:context.projectId, squad_id:context.squadId, participants,
        });
        if (!current()) return false;
        if (activeSessionId) markRead.mutate(activeSessionId);
        setSelectedAgentId(agent.id);
        setActiveSession(session.id);
        requestInputFocus();
        return true;
      } catch {
        toast.error(t(($) => $.input.send_failed_toast));
        return false;
      }
    },
    [activeSessionId, createGroupSession, markRead, qc,wsId,accountId,t,projects,squads,projectsLoaded,squadsLoaded,
      requestInputFocus,setSelectedAgentId,setActiveSession],
  );

  const allowProjectClear = executionScopeLoaded && !executionScope.needsProject && !currentSession?.is_project_default;
  const handleProjectChange = useCallback(
    (projectId: string | null) => {
      if (projectId === activeProjectId || !executionScopeLoaded) return;
      if (projectId === null ? !allowProjectClear : !availableProjects.some((item) => item.id === projectId)) {
        toast.error(t(($) => $.input.scope_unavailable));
        return;
      }
      uiLogger.info("selectProjectContext", {
        from: activeProjectId,
        to: projectId,
        previousSessionId: activeSessionId,
      });
      const plan = planProjectContextChange({
        targetProjectId: projectId,
        activeSessionId,
        currentSession: currentSession ?? null,
      });
      switch (plan.kind) {
        case "awaitSession":
          return;
        case "detachCurrent":
          setSessionProject.mutate({ sessionId: plan.sessionId, projectId: null });
          break;
        case "startFreshChat":
          setSelectedAgentId(plan.agentId);
          setSelectedSquadId(activeSquadId);
          setSelectedProjectId(plan.projectId);
          setActiveSession(null);
          break;
        case "setDraftProject":
          setSelectedProjectId(plan.projectId);
          break;
      }
      requestInputFocus();
    },
    [
      activeProjectId,
      activeSessionId,
      currentSession,
      executionScopeLoaded, allowProjectClear, availableProjects, t,
      setSessionProject,
      setSelectedAgentId,
      setSelectedProjectId,
      setSelectedSquadId,
      activeSquadId,
      setActiveSession,
      requestInputFocus,
    ],
  );

  const handleSquadChange = useCallback((squadId: string | null) => {
    if (squadId === activeSquadId || !activeAgent || !executionScopeLoaded) return;
    // Keep the origin visible. An incompatible choice blocks sending until
    // the user selects a compatible project or switches back.
    setSelectedAgentId(activeAgent.id);
    setSelectedProjectId(activeProjectId);
    setSelectedSquadId(squadId);
    if (activeSessionId) setActiveSession(null);
    requestInputFocus();
  }, [activeSquadId, activeSessionId, activeAgent, executionScopeLoaded,
    activeProjectId, requestInputFocus, setActiveSession, setSelectedAgentId, setSelectedProjectId, setSelectedSquadId]);

  // Archiving the chat currently in view would otherwise strand the
  // conversation pane on a now read-only, "dangling" session. Mirror the Inbox
  // list: advance selection to the next chat in the (sorted, non-archived)
  // history, fall back to the previous one, and clear only when nothing is
  // left. Routing the non-null advance through handleSelectSession keeps
  // selectedAgentId in sync, so a follow-up "new chat" still defaults to the
  // right agent even when the next chat belongs to a different agent. A no-op
  // when the archived session isn't the open one — that selection stays put.
  const advanceSelectionAfterArchive = useCallback(
    (session: { id: string; agent_id: string }): ChatArchiveAdvanceResult => {
      if (activeSessionId !== session.id) return { moved: false };
      const history = sortChatSessions(
        sessions.filter((s) => s.status !== "archived"),
      );
      const idx = history.findIndex((s) => s.id === session.id);
      const next = history[idx + 1] ?? null;
      if (next) {
        handleSelectSession(next);
        return { moved: true, targetSessionId: next.id, direction: "next" };
      }
      const prev = history[idx - 1] ?? null;
      if (prev) {
        handleSelectSession(prev);
        return { moved: true, targetSessionId: prev.id, direction: "prev" };
      }
      setActiveSession(null);
      return { moved: true, targetSessionId: null, direction: null };
    },
    [activeSessionId, sessions, handleSelectSession, setActiveSession],
  );

  const archiveSession = useCallback(
    async (sessionId: string) => {
      if (sessions.find((s) => s.id === sessionId)?.is_project_default) return false;
      const active = activeSessionId;
      try {
        await setArchived.mutateAsync({ sessionId, archived: true });
        return getCurrentWsId() === wsId && useAuthStore.getState().user?.id === accountId &&
          useChatStore.getState().activeSessionId === active;
      } catch {
        toast.error(t(($) => $.list.archive_failed));
        return false;
      }
    },
    [sessions, activeSessionId, setArchived, wsId, accountId, t],
  );

  return {
    // Shared single-session conversation engine
    conversation,
    // identity / lists
    wsId,
    accountId,
    user,
    agents,
    availableAgents,
    agentsSettled,
    agentsLoading,
    sessions,
    sessionsLoading,
    sessionsError,
    retrySessions: () => {
      void refetchSessions();
    },
    projects: availableProjects,
    groupCatalog: {
      workspaceId: wsId, projects, squads, loaded: projectsLoaded && squadsLoaded,
      failed: projectQuery.isError || squadQuery.isError,
      retry: () => {
        if (projectQuery.isError) void projectQuery.refetch();
        if (squadQuery.isError) void squadQuery.refetch();
      },
      currentAgentId: activeAgent?.id,
      current: { projectId: activeProjectId, squadId: activeSquadId },
    },
    scopeBlocked,
    scopeFailed,
    invalidScope,
    needsScopeChoice,
    retryScope,
    resetDraftScope,
    activeSessionId,
    selectedAgentId,
    activeProjectId,
    activeSquadId,
    squads: availableSquads,
    workspaceScopeAllowed,
    allowProjectClear,
    projectContextUnsupported: projectContextSupport === false,
    isProjectUpdating:
      setSessionProject.isPending || !executionScopeLoaded || (!!activeSessionId && !currentSession),
    currentSession,
    isSessionArchived,
    isAgentArchived: conversation.isAgentArchived,
    isAgentAccessRevoked: conversation.isAgentAccessRevoked,
    isAgentRuntimeBound: conversation.isAgentRuntimeBound,
    activeAgent,
    slashSkills: conversation.slashSkills,
    noAgent,
    availability: conversation.availability,
    // pending task & wakeups
    pendingTask: conversation.pendingTask,
    pendingTaskLoading: conversation.pendingTaskLoading,
    pendingTaskId: conversation.pendingTaskId,
    wakeups: conversation.wakeups,
    // draft restore
    restoreDraftRequest: conversation.restoreDraftRequest,
    handleRestoreDraftApplied: conversation.handleRestoreDraftApplied,
    // compose-box focus nonce (bumped on new chat)
    focusInputRequest: conversation.focusInputRequest,
    conversationStarterRequest: conversation.conversationStarterRequest,
    handleConversationStarterApplied: conversation.handleConversationStarterApplied,
    sendConversationStarter: conversation.sendConversationStarter,
    draftInsertRequest: conversation.draftInsertRequest,
    handleDraftInsertApplied: conversation.handleDraftInsertApplied,
    insertIntoDraft: conversation.insertIntoDraft,
    // actions
    handleSend: conversation.handleSend,
    handleStop: conversation.handleStop,
    handleSendQueuedTaskNow: conversation.handleSendQueuedTaskNow,
    handleEditQueuedTask: conversation.handleEditQueuedTask,
    handleUpdateQueuedTask: conversation.handleUpdateQueuedTask,
    handleMoveQueuedTask: conversation.handleMoveQueuedTask,
    handleRemoveQueuedTask: conversation.handleRemoveQueuedTask,
    handleClearQueuedTasks: conversation.handleClearQueuedTasks,
    uploadEnabled: conversation.uploadEnabled,
    enqueueLocalRestore: conversation.enqueueLocalRestore,
    requestInputFocus: conversation.requestInputFocus,
    handlePrioritizeQueuedTask: conversation.handlePrioritizeQueuedTask,
    handleNewChat,
    handleStartNewChat,
    handleStartNewGroupChat,
    handleSelectAgent,
    handleSelectSession,
    handleProjectChange,
    handleSquadChange,
    advanceSelectionAfterArchive,
    archiveSession,
    // store setters (for surfaces that sync selection to the URL, etc.)
    setActiveSession,
    setSelectedAgentId,
  };
}

/**
 * Full workspace chat controller (workspace navigation + single `messagesPage`
 * owner) used by full-page `ChatPage`.
 */
export function useChatController(opts?: {
  isActive?: boolean;
}) {
  const isActive = opts?.isActive ?? true;
  const workspace = useChatWorkspaceController({ isActive });
  const sessionMessages = useChatSessionMessages({
    sessionId: workspace.activeSessionId,
    enabled: isActive,
    pendingTask: workspace.conversation.pendingTask,
    pendingTaskLoading: workspace.conversation.pendingTaskLoading,
    optimisticMessages: workspace.conversation.optimisticMessages,
    optimisticBaselineById: workspace.conversation.optimisticBaselineById,
  });

  const conversation = {
    ...workspace.conversation,
    ...sessionMessages,
  };

  return {
    ...workspace,
    conversation,
    messages: sessionMessages.messages,
    showSkeleton: sessionMessages.showSkeleton,
    hasMessages: sessionMessages.hasMessages,
    hasOlderMessages: sessionMessages.hasOlderMessages,
    isFetchingOlderMessages: sessionMessages.isFetchingOlderMessages,
    fetchOlderMessages: sessionMessages.fetchOlderMessages,
  };
}
