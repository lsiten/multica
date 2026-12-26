/**
 * Chat tab — single-screen IA.
 *
 * Layout:
 *   View ─ Header(center: ChatTitleButton, right: ChatSessionActions)
 *        ─ (NoAgentBanner?)
 *        ─ KeyboardAvoidingView ─ ChatMessageList (includes live status
 *                                                  + timeline in its
 *                                                  ListFooterComponent)
 *                                ─ OfflineBanner
 *                                ─ ChatComposer
 *
 * Session switching, agent selection, and session deletion all happen
 * inside this screen via Modal sheets — there is no `/chat/[id]` sub-route.
 *
 * State (all local, none in Zustand):
 *   - activeSessionId   — which session is being viewed (null = new chat blank)
 *   - selectedAgentId   — overrides currentSession.agent_id when set (used
 *                         when starting a new chat with a freshly-picked agent)
 *   - sessionSheetOpen  — bottom modal visibility
 *   - agentPickerOpen   — bottom modal visibility
 *
 * Side effects:
 *   - useChatSessionRealtime(activeSessionId) for per-record WS events
 *   - auto markRead when entering a session with has_unread
 *   - ensureSession dedupe ref for concurrent first-message sends
 *
 * Optimistic send burst mirrors web's chat-window.tsx send sequence
 * (packages/views/chat/components/chat-window.tsx ~262-345):
 *   seed messages → seed pendingTask → flip activeSessionId → POST →
 *   patch pendingTask with server task_id + created_at.
 *
 * During a reply on a queue-capable server, Send asks to add the message to
 * that reply (`steer`) and the composer's Queue action keeps it for the next
 * turn. The server decides whether steering applies; an accepted steer keeps
 * the running head instead of seeding a new turn.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActionSheetIOS,
  Alert,
  KeyboardAvoidingView,
  Platform,
  View,
  Pressable,
} from "react-native";
import { router, useFocusEffect, useIsFocused, useLocalSearchParams } from "expo-router";
import { useMobileChatTaskPreviews } from "@/components/issue/task-operation-preview";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  Agent,
  ChatMessage,
  ChatPendingTask,
  ChatAutonomyPolicyOverride,
} from "@multica/core/types";
import {
  enqueuePendingChatTask,
  hideQueuedChatMessages,
  removePendingChatTask,
} from "@multica/core/chat/pending";
import { refetchChatSessionsAfterCommit } from "@multica/core/chat/session-list";
import { canAssignAgentToIssue } from "@multica/core/permissions/rules";
import { api } from "@/data/api";
import { useAuthStore } from "@/data/auth-store";
import { useWorkspaceStore } from "@/data/workspace-store";
import { agentListOptions } from "@/data/queries/agents";
import { memberListOptions } from "@/data/queries/members";
import {
  chatKeys,
  chatMessagesOptions,
  chatSessionsOptions,
  pendingChatTaskOptions,
  taskMessagesOptions,
} from "@/data/queries/chat";
import {
  useCreateChatSession,
  useDeleteChatSession,
  useMarkChatSessionRead,
} from "@/data/mutations/chat";
import {
  DRAFT_NEW_SESSION,
  useChatDraftsStore,
} from "@/data/stores/chat-drafts-store";
import { useChatSessionPickerStore } from "@/data/stores/chat-session-picker-store";
import { useMobileRunningAgentReplyStore } from "@/data/stores/running-agent-reply-store";
import { useChatSessionRealtime } from "@/data/realtime/use-chat-session-realtime";
import {
  reconcileAcceptedChatSend,
} from "@/data/realtime/chat-ws-updaters";
import { useWorkspaceAgentAvailability } from "@/lib/workspace-agent-availability";
import { queuedChatMessages } from "@/lib/chat-queued-messages";
import { chatSessionDisplayTitle } from "@/lib/chat-session-title";
import { sendFailureMessage } from "@/lib/dispatch-reason";
import { useT } from "@/lib/i18n";
import { useAgentPresence } from "@/lib/use-agent-presence";
import { Text } from "@/components/ui/text";
import { composeChatReferences } from "@multica/core/chat/document-reference";
import { quoteKey, removeQuotes, useChatReferences, validateQuotes } from "@/data/stores/chat-references";
import { resolveProjectWorkspaceItem } from "@/data/workspace-review-metadata";
import { useChatScope, useChatScopeChoice } from "@/data/queries/chat-scope";
import { runtimeListOptions } from "@/data/queries/runtimes";
import { Header } from "@/components/ui/header";
import { ChatTitleButton } from "@/components/chat/chat-title-button";
import { ChatSessionActions } from "@/components/chat/chat-session-actions";
import { ChatQuotePreview } from "@/components/chat/chat-quote-preview";
import { ChatPolicy } from "@/components/chat/chat-policy";
import { useChatQueue } from "@/components/chat/use-chat-queue";
import { ChatMessageList } from "@/components/chat/chat-message-list";
import { ChatComposer } from "@/components/chat/chat-composer";
import { AgentPickerSheet } from "@/components/chat/agent-picker-sheet";
import { NoAgentBanner } from "@/components/chat/no-agent-banner";
import { OfflineBanner } from "@/components/chat/offline-banner";
import { RuntimeRequiredBanner } from "@/components/chat/runtime-required-banner";
import { useChatSelectStore } from "@/data/chat-select-store";
import { isAgentRuntimeBound } from "@/lib/is-agent-runtime-bound";

export default function ChatTab() {
  const qc = useQueryClient();
  const { t } = useT("chat");
  const { t: labels } = useT("collaboration");
  const wsId = useWorkspaceStore((s) => s.currentWorkspaceId);
  const wsSlug = useWorkspaceStore((s) => s.currentWorkspaceSlug);
  const userId = useAuthStore((s) => s.user?.id);

  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  const isFocused = useIsFocused();
  // A route replacement can leave the previous chat mounted underneath.
  // Only the new destination owns this navigation request.
  const { session: requestedSession, newAgent } = useLocalSearchParams<{
    session?: string;
    newAgent?: string;
  }>();
  const intent = requestedSession || newAgent ? JSON.stringify([requestedSession, newAgent]) : undefined;
  const [appliedIntent, setAppliedIntent] = useState<string>();
  useEffect(() => {
    if (isFocused && intent && intent === appliedIntent)
      router.setParams({ session: undefined, newAgent: undefined });
  }, [isFocused, intent, appliedIntent]);
  const [agentPickerOpen, setAgentPickerOpen] = useState(false);

  // Bridge to the chat-sessions formSheet route. Mirror local
  // activeSessionId into the store so the picker can render the current
  // selection's check mark; consume the picker's one-shot select request
  // via useEffect.
  const setStoreActiveSessionId = useChatSessionPickerStore((s) => s.setActiveSessionId);
  const selectRequest = useChatSessionPickerStore((s) => s.selectRequest);
  const consumeSelect = useChatSessionPickerStore((s) => s.consumeSelect);
  const runningAgentReply = useMobileRunningAgentReplyStore((s) => s.runningAgentReply);
  const hydrateRunningAgentReply = useMobileRunningAgentReplyStore((s) => s.hydratePreference);
  useEffect(() => {
    if (isFocused) setStoreActiveSessionId(activeSessionId);
  }, [isFocused, activeSessionId, setStoreActiveSessionId]);
  useEffect(() => {
    hydrateRunningAgentReply();
  }, [hydrateRunningAgentReply]);

  // ── Server state ───────────────────────────────────────────────────────
  const { data: sessions = [], isSuccess: sessionsLoaded } = useQuery(chatSessionsOptions(wsId));
  const { data: agents = [] } = useQuery(agentListOptions(wsId));
  const { data: members = [] } = useQuery(memberListOptions(wsId));

  // ── Auto-hydrate active session on first Chat tab entry ────────────────
  // Mobile-only deviation from web: web's chat-window opens to an empty
  // state when no `activeSessionId` is persisted; on a phone, picking
  // a session is 4 taps, so jump straight to the most recent session.
  // Hydration is one-shot per workspace.
  const [hydratedWs, setHydratedWs] = useState<string | null>(null);
  if (wsId && sessionsLoaded && hydratedWs !== wsId) {
    setHydratedWs(wsId);
    if (!intent && !selectRequest && !selectedAgentId)
      setActiveSessionId(sessions.find((session) => session.status === "active")?.id ?? null);
  }
  if (intent !== appliedIntent) {
    setAppliedIntent(intent);
    if (intent) {
      setActiveSessionId(requestedSession || null);
      setSelectedAgentId(requestedSession ? null : (newAgent ?? null));
    }
  }
  const { data: messages = [], isLoading: messagesLoading } = useQuery(
    chatMessagesOptions(activeSessionId),
  );
  const { data: pendingTask } = useQuery(pendingChatTaskOptions(activeSessionId));
  const visibleMessages = hideQueuedChatMessages(messages, pendingTask);
  const queuedMessages = queuedChatMessages(pendingTask, messages);
  const queue = useChatQueue(wsId, activeSessionId, pendingTask?.task_id);
  // Live execution trace for the in-flight task. `task:message` WS events
  // append rows to this same cache key via `appendTaskMessage`, so the
  // list/pill stay in sync without a polling fetch. `enabled` is gated by
  // `isTaskMessageTaskId` inside taskMessagesOptions — optimistic ids
  // never hit the network.
  const { data: liveTaskMessages = [] } = useQuery(taskMessagesOptions(pendingTask?.task_id));

  // ── Derived ────────────────────────────────────────────────────────────
  const memberRole = useMemo(
    () => members.find((m) => m.user_id === userId)?.role ?? null,
    [members, userId],
  );

  // The picker must list only agents this user can actually TRIGGER — sending
  // a message enqueues a run, so it clears the server's invoke gate
  // (`canInvokeAgent`), which has no admin bypass. Shared rule, not a mobile
  // copy: a local mirror drifted from it and let admins pick a teammate's
  // personal agent only to be 403'd on send (MUL-6380 / GH #7180).
  const availableAgents = useMemo(
    () =>
      agents.filter(
        (a) =>
          !a.archived_at && canAssignAgentToIssue(a, { userId: userId ?? null, role: memberRole }).allowed,
      ),
    [agents, userId, memberRole],
  );

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) ?? null,
    [sessions, activeSessionId],
  );

  // A bound conversation always owns its agent. Pending selection updates
  // must never expose a different runtime while the session row loads.
  const currentAgent: Agent | null = useMemo(() => {
    if (activeSessionId) {
      return activeSession ? (agents.find((a) => a.id === activeSession.agent_id) ?? null) : null;
    }
    return selectedAgentId
      ? (availableAgents.find((a) => a.id === selectedAgentId) ?? null)
      : (availableAgents[0] ?? null);
  }, [selectedAgentId, availableAgents, activeSessionId, activeSession, agents]);

  // A session outlives the permission that created it: the agent can be flipped
  // to personal, change owner, or drop this member from its allow-list, and the
  // server then refuses every send with `invocation_not_allowed` while still
  // serving the transcript (MUL-4525 — read uses the view gate, send re-runs the
  // invoke gate). `currentAgent` deliberately resolves an open session's agent
  // from the FULL list so the header stays honest, which means the picker filter
  // above cannot cover this case — judge the bound agent too (MUL-6380).
  const accessRevoked =
    currentAgent !== null &&
    !canAssignAgentToIssue(currentAgent, {
      userId: userId ?? null,
      role: memberRole,
    }).allowed;

  const availability = useWorkspaceAgentAvailability();
  const presenceDetail = useAgentPresence(wsId, currentAgent?.id);
  const presenceAvailability = presenceDetail === "loading" ? undefined : presenceDetail.availability;
  const isArchived = activeSession?.status === "archived";
  const runtimeBound = currentAgent !== null && isAgentRuntimeBound(currentAgent);
  useMobileChatTaskPreviews(wsId, activeSessionId, visibleMessages, pendingTask, activeSession?.title);
  const sending = !!pendingTask?.task_id;

  const scope = useChatScope(currentAgent?.id, activeSession, !accessRevoked && !isArchived);
  const { projectId, squadId, blocked: scopeBlocked } = scope;
  const groupAuthors = useMemo(() => {
    if (activeSession?.kind !== "group") return undefined;
    const map = new Map<string, string>();
    for (const agent of agents) map.set("agent:" + agent.id, agent.name);
    for (const person of members) {
      if (person.user_id !== userId && person.name) map.set("member:" + person.user_id, person.name);
    }
    return map;
  }, [activeSession?.kind, agents, members, userId]);
  const { data: runtimes } = useQuery(runtimeListOptions(wsId));
  const runtime = runtimes?.find((item) => item.id === currentAgent?.runtime_id);
  const scopeLabel: string = scope.failed
    ? labels("retry")
    : scope.invalid
      ? labels("chat.invalid")
      : !scope.loaded
        ? labels("loading")
        : scope.needsSquad
          ? labels("chat.selectSquad")
          : scope.missing
            ? labels("chat.selectProject")
            : labels("chat.using", {
                name: [
                  scope.selectedProject?.title ?? labels("chat.workspace"),
                  scope.selectedSquad?.name,
                  runtime?.name,
                ]
                  .filter(Boolean)
                  .join(" · "),
              });
  const sourceKey = JSON.stringify([userId, wsId, currentAgent?.id, activeSessionId, projectId, squadId]);
  const [nextPolicy, setNextPolicy] = useState<{ key: string; policy: ChatAutonomyPolicyOverride } | null>(
    null,
  );
  const policy = nextPolicy?.key === sourceKey ? nextPolicy.policy : null;
  if (nextPolicy && nextPolicy.key !== sourceKey) setNextPolicy(null);
  const fileKey = quoteKey(userId, wsId, activeSessionId);
  const quotes = useChatReferences((s) => s.drafts[fileKey]);
  const currentSource = useRef(sourceKey);
  const validating = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      validating.current?.abort();
    },
    [sourceKey],
  );
  useEffect(() => {
    currentSource.current = sourceKey;
    return () => {
      currentSource.current = "";
    };
  }, [sourceKey]);
  // ── Drafts ─────────────────────────────────────────────────────────────
  const draftKey =
    activeSessionId ??
    JSON.stringify([DRAFT_NEW_SESSION, userId, wsId, currentAgent?.id, projectId, squadId]);
  const draft = useChatDraftsStore((s) => s.drafts[draftKey] ?? "");
  const setDraft = useChatDraftsStore((s) => s.setDraft);
  const clearDraft = useChatDraftsStore((s) => s.clearDraft);
  const promoteNewDraft = useChatDraftsStore((s) => s.promoteNewDraft);

  // ── Realtime ───────────────────────────────────────────────────────────
  useChatSessionRealtime(activeSessionId, () => {
    setActiveSessionId(null);
  });

  // Exit text-selection mode whenever the chat tab loses focus. Expo
  // Router bottom tabs stay mounted across tab switches, so a plain
  // useEffect cleanup wouldn't fire — useFocusEffect is the navigation-
  // aware equivalent.
  useFocusEffect(useCallback(() => () => useChatSelectStore.getState().clear(), []));

  // ── Auto markRead while viewing a session with unread state ──────────
  const markRead = useMarkChatSessionRead();
  useEffect(() => {
    if (!isFocused) return;
    if (!activeSessionId) return;
    if (!activeSession?.has_unread) return;
    markRead.mutate(activeSessionId);
  }, [isFocused, activeSessionId, activeSession?.has_unread, markRead]);

  // ── Mutations ──────────────────────────────────────────────────────────
  const createSession = useCreateChatSession();
  const deleteSession = useDeleteChatSession();

  // ── Send burst ─────────────────────────────────────────────────────────
  const sessionPromiseRef = useRef<{ key: string; promise: Promise<string | null> } | null>(null);

  const ensureSession = useCallback(async (): Promise<string | null> => {
    if (activeSessionId) return activeSessionId;
    if (!currentAgent) return null;
    if (sessionPromiseRef.current?.key === sourceKey) return sessionPromiseRef.current.promise;

    const promise = (async () => {
      try {
        // Untitled on purpose: the server derives the title from the first
        // message it accepts, the same rule for every client and channel.
        const session = await createSession.mutateAsync({
          agent_id: currentAgent.id,
          project_id: projectId,
          squad_id: squadId,
        });
        return session.id;
      } finally {
        if (sessionPromiseRef.current?.key === sourceKey) sessionPromiseRef.current = null;
      }
    })();
    sessionPromiseRef.current = { key: sourceKey, promise };
    return promise;
  }, [activeSessionId, currentAgent, createSession, sourceKey, projectId, squadId]);

  const handleSend = useCallback(
    async (
      content: string,
      attachmentIds: string[] = [],
      options: { clearDraft?: boolean; queue?: boolean } = {},
    ) => {
      if (!currentAgent) throw new Error("Agent unavailable");
      // Invoke permission was revoked while this session was open — the server
      // would refuse before persisting anything. The composer is disabled in
      // this state; this is the belt-and-braces guard.
      if (accessRevoked) {
        Alert.alert(t("alerts.no_permission_title"), t("alerts.no_permission_message"));
        throw new Error("Permission changed");
      }
      if (!runtimeBound) {
        Alert.alert(t("alerts.runtime_title"), t("alerts.runtime_message"));
        throw new Error("Runtime unavailable");
      }

      if (scopeBlocked || !wsId) {
        Alert.alert(t("alerts.not_sent"), labels("chat.missing"));
        throw new Error("Chat scope unavailable");
      }
      const selected = options.clearDraft === false ? undefined : quotes;
      if (selected?.length) {
        const controller = new AbortController();
        validating.current?.abort();
        validating.current = controller;
        const valid = await validateQuotes(
          fileKey,
          selected,
          resolveProjectWorkspaceItem,
          controller.signal,
          (ref, signal) => api.validateRecoveredQuote(wsId, ref, signal),
        ).catch(() => false);
        if (!valid || useChatReferences.getState().drafts[fileKey] !== selected) {
          if (!controller.signal.aborted) Alert.alert(t("alerts.not_sent"), labels("chat.referenceChanged"));
          throw new Error("Chat reference changed");
        }
        content = composeChatReferences(
          content,
          selected.map((file) => file.reference),
        );
      }
      const isNewSession = !activeSessionId;
      let sessionId: string | null;
      try {
        sessionId = await ensureSession();
      } catch (err) {
        // Session create runs the same invoke gate as a send, so a permission
        // change refuses here too — and this is the only layer that sees the
        // reason code (MUL-6380).
        Alert.alert(t("alerts.not_sent"), sendFailureMessage(err, t));
        throw err;
      }
      if (
        !sessionId ||
        currentSource.current !== sourceKey ||
        useAuthStore.getState().user?.id !== userId ||
        useWorkspaceStore.getState().currentWorkspaceId !== wsId
      )
        throw new Error("Chat context changed");

      const sentAt = new Date().toISOString();
      const optimistic: ChatMessage = {
        id: `optimistic-${Date.now()}`,
        chat_session_id: sessionId,
        role: "user",
        content,
        task_id: null,
        created_at: sentAt,
      };
      const optimisticTaskId = `optimistic-${optimistic.id}`;
      qc.setQueryData<ChatMessage[]>(chatKeys.messages(sessionId), (old) =>
        old ? [...old, optimistic] : [optimistic],
      );
      qc.setQueryData<ChatPendingTask>(chatKeys.pendingTask(sessionId), (old) =>
        enqueuePendingChatTask(
          old,
          {
            task_id: optimisticTaskId,
            status: "queued",
            created_at: sentAt,
            message_id: optimistic.id,
            content,
          },
          Boolean(old?.task_id),
        ),
      );
      try {
        // One request per tap, never replayed: a send whose outcome is unknown
        // fails visibly and keeps the draft, so a retry is the user's choice.
        const result = await api.sendChatMessage(sessionId, content, {
          attachmentIds: attachmentIds.length > 0 ? attachmentIds : undefined,
          queue:
            options.queue ||
            !!selected?.length ||
            activeSession?.kind === "group",
          autonomyPolicy: options.clearDraft === false ? null : policy,
          workspaceId: wsId,
          expectedContext: {
            agent_id: currentAgent.id,
            project_id: projectId,
            squad_id: squadId,
            runtime_id: currentAgent.runtime_id,
          },
        });
        if (options.clearDraft !== false && policy)
          setNextPolicy((previous) =>
            previous?.key === sourceKey && previous.policy === policy ? null : previous,
          );
        if (result.attachment_ids && attachmentIds.some((id) => !result.attachment_ids?.includes(id))) {
          Alert.alert(t("alerts.attachment_missing"));
        }
        // Replace the local bubble before reconciling pending state. When the
        // server says this is a follow-up, its real message id lets the shared
        // queue filter hide it immediately instead of waiting for the refetch.
        reconcileAcceptedChatSend(qc, {
          chat_session_id: sessionId,
          optimistic_message_id: optimistic.id,
          optimistic_task_id: optimisticTaskId,
          content,
          result,
        });
        // This send just committed the new session's server-derived title.
        if (selected) removeQuotes(fileKey, selected);
        if (isNewSession) {
          if (currentSource.current === sourceKey) {
            promoteNewDraft(sessionId, draftKey);
            setActiveSessionId(sessionId);
          }
          void refetchChatSessionsAfterCommit(qc, chatKeys.sessions(wsId));
        }
        if (options.clearDraft !== false && useChatDraftsStore.getState().drafts[sessionId] === content) {
          clearDraft(sessionId);
        }
      } catch (err) {
        qc.setQueryData<ChatMessage[]>(chatKeys.messages(sessionId), (old) =>
          old ? old.filter((m) => m.id !== optimistic.id) : old,
        );
        qc.setQueryData<ChatPendingTask>(chatKeys.pendingTask(sessionId), (old) =>
          removePendingChatTask(old, optimisticTaskId),
        );
        // The composer restores the draft on a thrown rejection but says nothing
        // about it, so a revoked-permission 403 used to read as a silent no-op
        // (MUL-6380). Name the cause here: only this layer sees the error body.
        Alert.alert(t("alerts.not_sent"), sendFailureMessage(err, t));
        throw err;
      }
    },
    [
      wsId,
      activeSessionId,
      activeSession,
      quotes,
      fileKey,
      scopeBlocked,
      policy,
      projectId,
      squadId,
      sourceKey,
      draftKey,
      labels,
      userId,
      currentAgent,
      accessRevoked,
      runtimeBound,
      ensureSession,
      qc,
      t,
      promoteNewDraft,
      clearDraft,
    ],
  );

  // ── Cancel in-flight ───────────────────────────────────────────────────
  const handleStop = () => {
    if (pendingTask?.task_id)
      queue.action(pendingTask.status === "queued" && !pendingTask.group_continuation ? "edit" : "stop", pendingTask.task_id);
  };

  const handleFailureAction = useCallback(
    async (message: ChatMessage, action: "retry" | "continue") => {
      if (action === "continue") {
        if (!message.task_id) {
          Alert.alert(t("alerts.not_sent"), t("failure.default"));
          return;
        }
        try {
          await api.continueChatTask(message.chat_session_id, message.task_id);
          await qc.invalidateQueries({ queryKey: chatKeys.pendingTask(message.chat_session_id) });
        } catch (err) {
          Alert.alert(t("alerts.not_sent"), sendFailureMessage(err, t));
        }
        return;
      }
      await queue.retry(message);
    },
    [queue, qc, t],
  );

  // ── Header / sheet actions ─────────────────────────────────────────────
  const handleNewChat = useCallback(() => {
    if (availableAgents.length > 1) {
      setAgentPickerOpen(true);
      return;
    }
    useChatScopeChoice.setState({ key: "", projectId: null, squadId: null });
    setSelectedAgentId(null);
    setActiveSessionId(null);
  }, [availableAgents.length]);

  const handlePickAgent = useCallback((agent: Agent) => {
    useChatScopeChoice.setState({ key: "", projectId: null, squadId: null });
    setSelectedAgentId(agent.id);
    setActiveSessionId(null);
  }, []);

  // Apply the user's pick from the chat-sessions route (or "no session"
  // when they delete the active one in the sheet).
  const [appliedSelect, setAppliedSelect] = useState<typeof selectRequest>(null);
  if (isFocused && !intent && selectRequest && selectRequest !== appliedSelect) {
    setAppliedSelect(selectRequest);
    setSelectedAgentId(selectRequest.agentId ?? null);
    setActiveSessionId(selectRequest.id);
  }
  useEffect(() => {
    if (isFocused && selectRequest && selectRequest === appliedSelect) consumeSelect(selectRequest);
  }, [isFocused, selectRequest, appliedSelect, consumeSelect]);

  const handleDeleteActive = useCallback(() => {
    if (!activeSession || activeSession.is_project_default) return;
    Alert.alert(
      t("alerts.delete_title"),
      chatSessionDisplayTitle(activeSession.title, t),
      [
        { text: t("common:actions.cancel"), style: "cancel" },
        {
          text: t("alerts.delete_confirm"),
          style: "destructive",
          onPress: () => {
            const id = activeSession.id;
            void deleteSession.mutateAsync(id).then(
              () => {
                if (useChatSessionPickerStore.getState().activeSessionId === id) setActiveSessionId(null);
              },
              () => Alert.alert(labels("chat.deletedFailed")),
            );
          },
        },
      ],
      { cancelable: true },
    );
  }, [activeSession, deleteSession, t, labels]);

  const sessionActions = () => {
    if (!activeSession || !wsSlug || activeSession.workspace_id !== wsId) return;
    const project = activeSession.project_id;
    const options = [
      { text: t("common:actions.cancel"), select: () => {} },
      {
        text: labels("group.settings"),
        select: () =>
          router.push({
            pathname: "/[workspace]/chat-settings",
            params: { workspace: wsSlug, sessionId: activeSession.id },
          }),
      },
      {
        text: labels("meeting.title"),
        select: () =>
          router.push({
            pathname: "/[workspace]/more/meetings",
            params: { workspace: wsSlug, sessionId: activeSession.id },
          }),
      },
      ...(project
        ? [
            {
              text: labels("chat.project"),
              select: () =>
                router.push({
                  pathname: "/[workspace]/project/[id]",
                  params: { workspace: wsSlug, id: project },
                }),
            },
            {
              text: t("projects:work_progress.attention"),
              select: () =>
                router.push({
                  pathname: "/[workspace]/project/[id]/attention",
                  params: { workspace: wsSlug, id: project },
                }),
            },
            {
              text: t("projects:delivery.title"),
              select: () =>
                router.push({
                  pathname: "/[workspace]/project/[id]/delivery",
                  params: { workspace: wsSlug, id: project },
                }),
            },
            {
              text: t("navigation:more_menu.applications"),
              select: () =>
                router.push({
                  pathname: "/[workspace]/more/applications",
                  params: { workspace: wsSlug, projectId: project },
                }),
            },
          ]
        : []),
      ...(activeSession.is_project_default
        ? []
        : [{ text: t("alerts.delete_confirm"), select: handleDeleteActive }]),
    ];
    ActionSheetIOS.showActionSheetWithOptions(
      {
        title: chatSessionDisplayTitle(activeSession.title, t),
        options: options.map((item) => item.text),
        cancelButtonIndex: 0,
        destructiveButtonIndex: activeSession.is_project_default ? undefined : options.length - 1,
      },
      (index) => options[index]?.select(),
    );
  };

  // ── Composer disabled-state ────────────────────────────────────────────
  const disabled =
    !currentAgent ||
    scopeBlocked ||
    accessRevoked ||
    availability === "none" ||
    isArchived === true ||
    !runtimeBound;
  const disabledReason = !currentAgent
    ? t("composer.no_agent")
    : accessRevoked
      ? t("composer.revoked")
      : availability === "none"
        ? t("composer.no_agents")
        : isArchived
          ? t("composer.archived")
          : !runtimeBound
            ? t("composer.runtime_required")
            : scopeBlocked
              ? labels("chat.missing")
              : undefined;

  return (
    <View className="flex-1 bg-background">
      <Header
        center={
          <ChatTitleButton
            currentSession={activeSession}
            currentAgent={currentAgent}
            onPress={() => {
              if (!wsSlug) return;
              router.push({
                pathname: "/[workspace]/chat-sessions",
                params: { workspace: wsSlug },
              });
            }}
          />
        }
        right={
          <ChatSessionActions
            showMore={!!activeSession}
            filesSession={
              wsSlug && activeSession?.workspace_id === wsId
                ? { workspace: wsSlug, sessionId: activeSession.id }
                : undefined
            }
            onMorePress={sessionActions}
            onNewPress={handleNewChat}
          />
        }
      />
      {availability === "none" ? <NoAgentBanner /> : null}
      <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} className="flex-1">
        <ChatMessageList
          messages={visibleMessages}
          groupAuthors={groupAuthors}
          loading={messagesLoading}
          hasSessions={sessions.length > 0}
          agent={currentAgent}
          onPickPrompt={(text) => setDraft(draftKey, text)}
          onQuickAction={(action) => handleSend(action.prompt, [], { clearDraft: false })}
          quickActionsDisabled={sending || disabled}
          onFailureAction={handleFailureAction}
          failureActionsDisabled={sending || disabled}
          pendingTask={pendingTask}
          liveTaskMessages={liveTaskMessages}
          queuedMessages={queuedMessages}
          queueAction={!disabled && pendingTask?.supports_queue ? queue.action : undefined}
          queueBusy={queue.working}
          availability={presenceAvailability}
        />
        {runtimeBound ? (
          <OfflineBanner agentName={currentAgent?.name} availability={presenceAvailability} />
        ) : currentAgent ? (
          <RuntimeRequiredBanner agentName={currentAgent.name} />
        ) : null}
        {currentAgent && !accessRevoked && !isArchived && wsSlug && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={labels("chat.title")}
            onPress={() => {
              if (scope.failed) {
                scope.refresh();
                return;
              }
              router.push({
                pathname: "/[workspace]/chat-context",
                params: {
                  workspace: wsSlug,
                  agentId: currentAgent.id,
                  ...(activeSession ? { restart: "1", projectId: projectId ?? "" } : {}),
                },
              });
            }}
            className="min-h-11 flex-row items-center gap-2 px-4 py-1 active:bg-secondary"
          >
            <Text
              numberOfLines={2}
              className={
                scopeBlocked ? "flex-1 text-sm text-brand" : "flex-1 text-sm text-muted-foreground"
              }
            >
              {scopeLabel}
            </Text>
            <Text className="text-sm text-brand">
              {activeSession ? labels("chat.start") : labels("edit")}
            </Text>
          </Pressable>
        )}
        {quotes?.map((file) => (
          <ChatQuotePreview
            key={file.reference.id}
            reference={file.reference}
            remove={() => removeQuotes(fileKey, [file])}
          />
        ))}
        {!!currentAgent && !isArchived && (
          <ChatPolicy
            key={sourceKey}
            policy={policy}
            disabled={disabled}
            change={(value) => setNextPolicy(value ? { key: sourceKey, policy: value } : null)}
          />
        )}
        <ChatComposer
          quoteScope={fileKey}
          canSupplement={
            !!pendingTask?.can_supplement && !policy && activeSession?.kind !== "group" && !quotes?.length
          }
          sessionId={activeSessionId}
          hasReferences={!!quotes?.length}
          key={draftKey}
          voiceContext={{
            scope: sourceKey,
            agentId: currentAgent?.id,
            agentRuntimeId: currentAgent?.runtime_id ?? undefined,
          }}
          value={draft}
          onChangeText={(next) => setDraft(draftKey, next)}
          onSend={handleSend}
          onStop={handleStop}
          sending={sending}
          allowStop={
            !queue.working && (pendingTask?.status !== "queued" || pendingTask.supports_queue === true)
          }
          allowSendWhileSending={pendingTask?.supports_queue === true}
          canSteerWhileSending={pendingTask?.can_supplement}
          defaultReplyMode={runningAgentReply}
          disabled={disabled}
          disabledReason={disabledReason}
        />
      </KeyboardAvoidingView>

      <AgentPickerSheet
        visible={agentPickerOpen}
        agents={availableAgents}
        currentAgentId={currentAgent?.id ?? null}
        onPick={handlePickAgent}
        onClose={() => setAgentPickerOpen(false)}
      />
    </View>
  );
}
