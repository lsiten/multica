// @vitest-environment jsdom

import { StrictMode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { WorkspaceSlugProvider } from "@multica/core/paths";
import { useDocModeStore, composeChatReferences, useChatReferenceDraftStore } from "@multica/core/chat";
import { documentContentVersionKeys } from "@multica/core/chat/document-content-version-queries";
import { issueKeys } from "@multica/core/issues/queries";
import type { ChatReference } from "./components/chat-input";
import type { Agent, ChatPendingTask } from "@multica/core/types";
import { useAppearanceStore } from "@multica/core/appearance";
import { I18nProvider } from "@multica/core/i18n/react";
import { SidebarProvider } from "@multica/ui/components/ui/sidebar";
import enCommon from "../locales/en/common.json";
import enChat from "../locales/en/chat.json";
import { AppShellProvider } from "../layout/app-shell-context";
import {
  NavigationProvider,
  type NavigationAdapter,
} from "../navigation";

const TEST_RESOURCES = { en: { common: enCommon, chat: enChat } };

const lastMessageListProps = vi.hoisted(() => ({
  current: null as null | { revealKey?: string | null; enterTransition?: string | null },
}));
const mockArchiveOutcome = vi.hoisted(() => ({
  current: { moved: false } as
    | { moved: false }
    | { moved: true; targetSessionId: string; direction: "next" | "prev" }
    | { moved: true; targetSessionId: null; direction: null },
}));
const mockHasMessages = vi.hoisted(() => ({ current: false }));
const mockAdvanceSelectionAfterArchive = vi.hoisted(() =>
  vi.fn(() => {
    const outcome = mockArchiveOutcome.current;
    if (outcome.moved) mockSetActiveSession(outcome.targetSessionId);
    return outcome;
  }),
);
const mockArchiveSession = vi.hoisted(() => vi.fn());
const mockSelectSession = vi.hoisted(() => vi.fn());

// These tests target the page-level URL wiring (`?agent=` / `?session=`), so
// the conversation internals are stubbed and the controller is replaced with
// a ref-driven fake the tests can steer. The thread-list stub stays
// interactive: selecting a thread is the user action that must supersede a
// pending `?agent=` intent.
vi.mock("./components/chat-message-list", () => ({
  ChatMessageList: ({
    revealKey,
    enterTransition,
  }: {
    revealKey?: string | null;
    enterTransition?: string | null;
  }) => {
    lastMessageListProps.current = { revealKey, enterTransition };
    return (
      <div
        data-testid="chat-message-list"
        data-reveal-key={revealKey ?? ""}
        data-enter-transition={enterTransition ?? ""}
      >
        chat-message-list
      </div>
    );
  },
  ChatMessageSkeleton: () => <div>chat-message-skeleton</div>,
}));
vi.mock("./components/chat-input", () => ({
  ChatInput: ({ references = [] }: { references?: ChatReference[] }) => <div>chat-input{references.map((reference) => <span key={reference.id}>{composeChatReferences("", [reference])}</span>)}</div>,
}));
const mockChatContextItems = vi.hoisted(() => vi.fn(() => []));
vi.mock("./components/use-chat-context-items", () => ({
  useChatContextItems: mockChatContextItems,
}));
vi.mock("./components/chat-thread-list", () => ({
  ChatThreadList: ({
    activeSessionId,
    onSelectSession,
    onArchive,
  }: {
    activeSessionId: string | null;
    onSelectSession: (s: { id: string; agent_id: string }) => void;
    onArchive: (s: { id: string; agent_id: string }) => void;
  }) => (
    <div>
      <button
        type="button"
        onClick={() => onSelectSession({ id: "session-9", agent_id: "agent-9" })}
      >
        select-thread
      </button>
      <button
        type="button"
        onClick={() =>
          onArchive({ id: activeSessionId ?? "session-1", agent_id: "agent-1" })
        }
      >
        archive-active-thread
      </button>
    </div>
  ),
}));
const mockCurrentSession = vi.hoisted(() => ({
  current: null as { id: string; agent_id: string } | null,
}));

vi.mock("./components/chat-session-header", () => ({
  ChatSessionHeader: ({
    session,
    onArchive,
  }: {
    session: { id: string; agent_id: string };
    onArchive?: (s: { id: string; agent_id: string }) => void;
  }) => (
    <div>
      <span>chat-session-header</span>
      {onArchive && (
        <button type="button" onClick={() => onArchive(session)}>
          archive-from-header
        </button>
      )}
    </div>
  ),
}));
vi.mock("./components/chat-wakeups", () => ({
  ChatWakeupStrip: () => null,
  useChatWakeups: () => [],
}));
vi.mock("./components/new-chat-button", () => ({
  NewChatButton: () => <div>new-chat-button</div>,
  AgentPicker: () => <div>agent-picker</div>,
}));
vi.mock("./components/offline-banner", () => ({
  OfflineBanner: () => null,
}));
vi.mock("./components/no-agent-banner", () => ({
  NoAgentBanner: () => null,
}));
vi.mock("../common/app-requests", () => ({
  ChatAppRequests: () => null,
}));
vi.mock("../common/app-requests", () => ({
  ChatAppRequests: () => null,
}));
vi.mock("./components/archived-agent-banner", () => ({
  ArchivedAgentBanner: () => null,
}));
// Same width-driven layout mock the inbox page tests use: the deep-link tests
// all want the desktop two-pane layout, the breakpoint tests at the bottom set
// their own width.
// iPhone Duo's inner screen: 669px wide held upright, 951px held sideways.
const FOLD_INNER_PORTRAIT = 669;
const FOLD_INNER_LANDSCAPE = 951;
const TABLET = 768;
const DESKTOP = 1440;
const layout = vi.hoisted(() => ({ width: 1440 }));
vi.mock("@multica/ui/hooks/use-mobile", () => ({
  useIsMobile: () => layout.width < 768,
  useIsCompact: () => layout.width < 768,
}));
vi.mock("@multica/core/hooks", () => ({
  useWorkspaceId: () => "ws-1",
}));
vi.mock("../common/actor-avatar", () => ({
  ActorAvatar: () => <span data-testid="actor-avatar" />,
}));
vi.mock("@multica/core/paths", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@multica/core/paths")>()),
  useRequiredWorkspaceSlug: () => "acme",
  useWorkspaceSlug: () => "acme",
  useWorkspacePaths: () => ({ chat: () => "/acme/chat" }),
}));
const platformWorkspace = vi.hoisted(() => ({ slug: "acme" }));
vi.mock("@multica/core/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@multica/core/platform")>()),
  getCurrentSlug: () => platformWorkspace.slug,
}));

// The store mock is REACTIVE like real Zustand: setActiveSession replaces the
// snapshot and notifies subscribers, and the controller mock subscribes via
// useSyncExternalStore. A plain mutable ref would let React bail out of
// committing the post-effect re-render (no React state changed), leaving the
// DOM frozen on the first commit — which silently hides exactly the class of
// bug the StrictMode regression below exists to catch.
const storeRef = vi.hoisted(() => ({
  current: { activeSessionId: null as string | null },
}));
const storeListeners = vi.hoisted(() => new Set<() => void>());
const availableAgentsRef = vi.hoisted(() => ({ current: [] as Agent[] }));
const agentsSettledRef = vi.hoisted(() => ({ current: true }));
const pendingTaskRef = vi.hoisted((): { current: ChatPendingTask | null } => ({ current: null }));
const mockStartNewChat = vi.hoisted(() => vi.fn());
const mockToastError = vi.hoisted(() => vi.fn());
const mockSetActiveSession = vi.hoisted(() =>
  vi.fn((id: string | null) => {
    storeRef.current = { ...storeRef.current, activeSessionId: id };
    storeListeners.forEach((l) => l());
  }),
);
const subscribeToStore = vi.hoisted(() => (cb: () => void) => {
  storeListeners.add(cb);
  return () => storeListeners.delete(cb);
});

vi.mock("@multica/core/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@multica/core/auth")>()),
  useAuthStore: Object.assign(
    (selector: (state: { user: null }) => unknown) => selector({ user: null }),
    { getState: () => ({ user: null }) },
  ),
}));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: mockToastError },
}));

vi.mock("@multica/core/chat", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@multica/core/chat")>()),
  useChatStore: Object.assign(
    (selector?: (s: { activeSessionId: string | null }) => unknown) =>
      selector ? selector(storeRef.current) : storeRef.current,
    { getState: () => storeRef.current },
  ),
}));

vi.mock("./components/use-chat-controller", async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    useChatController: () => {
      const activeSessionId = useSyncExternalStore(
        subscribeToStore,
        () => storeRef.current,
      ).activeSessionId;
      const activeAgent = availableAgentsRef.current[0] ?? null;
      const pendingTask = pendingTaskRef.current;
      const pendingTaskId = pendingTask?.task_id ?? null;
      const handleSend = vi.fn();
      const handleStop = vi.fn();
      const handleRestoreDraftApplied = vi.fn();
      const handleConversationStarterApplied = vi.fn();
      const sendConversationStarter = vi.fn();
      const handleDraftInsertApplied = vi.fn();
      const insertIntoDraft = vi.fn();
      const fetchOlderMessages = vi.fn();
      const conversation = {
        wsId: "ws-1",
        user: { id: "user-1" },
        sessionId: activeSessionId,
        agent: activeAgent,
        isActive: true,
        isReadOnly: false,
        noAgent: false,
        isAgentArchived: false,
        isAgentAccessRevoked: false,
        isAgentRuntimeBound: true,
        isAgentRuntimeRequired: false,
        availability: "online" as const,
        statusBannerKind: null,
        slashSkills: [],
        canSend: true,
        inputDisabled: false,
        inputNoAgent: false,
        uploadEnabled: true,
        messages: [],
        visibleMessages: [],
        pendingTask,
        pendingTaskLoading: false,
        pendingTaskId,
        isRunning: !!pendingTaskId,
        canStopInFlightSend: false,
        allowSubmitWhileRunning: false,
        canSteerWhileRunning: undefined,
        hasOrderedFollowUps: false,
        showSkeleton: false,
        hasMessages: mockHasMessages.current,
        hasOlderMessages: false,
        isFetchingOlderMessages: false,
        fetchOlderMessages,
        wakeups: [],
        inputRef: { current: null },
        queuedTasks: [],
        displayQueuedTasks: [],
        isRestoringQueuedEdit: false,
        restoreDraftRequest: null,
        restoreDeferredMessage: undefined,
        handleRestoreDraftApplied,
        draftKeyOverride: undefined,
        editorKeyOverride: undefined,
        focusInputRequest: 0,
        requestInputFocus: vi.fn(),
        conversationStarterRequest: null,
        handleConversationStarterApplied,
        sendConversationStarter,
        draftInsertRequest: null,
        handleDraftInsertApplied,
        insertIntoDraft,
        handleSend,
        handleStop,
        cancelChatTask: vi.fn(),
        handleSendQueuedTaskNow: vi.fn(),
        handleEditQueuedTask: vi.fn(),
        handleUpdateQueuedTask: vi.fn(async () => true),
        handleMoveQueuedTask: vi.fn(),
        handleRemoveQueuedTask: vi.fn(),
        handleClearQueuedTasks: vi.fn(),
      };
      return {
        conversation,
        wsId: "ws-1",
        user: { id: "user-1" },
        agents: availableAgentsRef.current,
        availableAgents: availableAgentsRef.current,
        agentsSettled: agentsSettledRef.current,
        sessions: [],
        projects: [],
        activeSessionId,
        selectedAgentId: null,
        activeProjectId: null,
        projectContextUnsupported: false,
        isProjectUpdating: false,
        currentSession: mockCurrentSession.current,
        isSessionArchived: false,
        isAgentArchived: false,
        isAgentAccessRevoked: false,
        isAgentRuntimeBound: true,
        activeAgent,
        slashSkills: [],
        noAgent: false,
        availability: "online",
        messages: [],
        pendingTask: conversation.pendingTask,
        pendingTaskLoading: false,
        pendingTaskId: conversation.pendingTaskId,
        showSkeleton: false,
        hasMessages: mockHasMessages.current,
        hasOlderMessages: false,
        isFetchingOlderMessages: false,
        fetchOlderMessages,
        wakeups: [],
        restoreDraftRequest: null,
        handleRestoreDraftApplied,
        focusInputRequest: 0,
        conversationStarterRequest: null,
        handleConversationStarterApplied,
        sendConversationStarter,
        draftInsertRequest: null,
        handleDraftInsertApplied,
        insertIntoDraft,
        handleSend,
        handleStop,
        handleSendQueuedTaskNow: vi.fn(),
        handleEditQueuedTask: vi.fn(),
        handleUpdateQueuedTask: vi.fn(async () => true),
        handleMoveQueuedTask: vi.fn(),
        handleRemoveQueuedTask: vi.fn(),
        handleClearQueuedTasks: vi.fn(),
        uploadEnabled: true,
        handleNewChat: vi.fn(),
        handleStartNewChat: mockStartNewChat,
        handleSelectAgent: vi.fn(),
        handleSelectSession: mockSelectSession,
        handleProjectChange: vi.fn(),
        advanceSelectionAfterArchive: mockAdvanceSelectionAfterArchive,
        archiveSession: mockArchiveSession,
        setActiveSession: mockSetActiveSession,
        setSelectedAgentId: vi.fn(),
      };
    },
  };
});

import { ChatPage } from "./chat-page";

const agent: Agent = {
  id: "agent-1",
  workspace_id: "ws-1",
  runtime_id: "runtime-1",
  name: "Lambda",
  description: "",
  avatar_url: null,
  runtime_mode: "local",
  runtime_config: {},
  custom_args: [],
  visibility: "workspace",
  permission_mode: "public_to",
  invocation_targets: [{ target_type: "workspace", target_id: null }],
  status: "idle",
  max_concurrent_tasks: 1,
  model: "",
  owner_id: "user-2",
  skills: [],
  created_at: "2026-05-28T00:00:00Z",
  updated_at: "2026-05-28T00:00:00Z",
  archived_at: null,
  archived_by: null,
};

const NO_ACCESS_MSG = "You don't have access to chat with this agent.";

function renderPage(search: string, { strict = false } = {}) {
  const replace = vi.fn();
  let navigation: NavigationAdapter = {
    push: vi.fn(),
    replace,
    back: vi.fn(),
    pathname: "/acme/chat",
    searchParams: new URLSearchParams(search),
    hash: "",
    getShareableUrl: (path) => path,
  };
  // A fresh element per render — reusing one element object lets React bail
  // out of re-rendering, which would make the rerender-based tests vacuous.
  // ChatPage reads the client-only quick-actions pending marker via useQuery,
  // so the page needs a QueryClient like it has in the real app shell.
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
  qc.setQueryDefaults(["workspaces", "list"], { staleTime: Infinity });
  qc.setQueryData(["workspaces", "list"], [{ id: "ws-1", slug: "acme" }]);
  qc.setQueryData(issueKeys.detail("ws-1", "issue-doc"), {
    id: "issue-doc", revision: 1, description: "Document passage",
  });
  qc.setQueryData(documentContentVersionKeys.list("ws-1", { kind: "issue", id: "issue-doc" }), []);
  const makeUi = () => {
    const page = (
      <QueryClientProvider client={qc}>
        <WorkspaceSlugProvider slug="acme">
        <I18nProvider locale="en" resources={TEST_RESOURCES}>
          <NavigationProvider value={navigation}>
            <ChatPage />
          </NavigationProvider>
        </I18nProvider>
        </WorkspaceSlugProvider>
      </QueryClientProvider>
    );
    return strict ? <StrictMode>{page}</StrictMode> : page;
  };
  const view = render(makeUi());
  return {
    replace,
    rerender: (
      { pathname, search }: { pathname?: string; search?: string } = {},
    ) => {
      navigation = {
        ...navigation,
        pathname: pathname ?? navigation.pathname,
        searchParams:
          search === undefined ? navigation.searchParams : new URLSearchParams(search),
      };
      view.rerender(makeUi());
    },
  };
}

beforeEach(() => {
  useChatReferenceDraftStore.setState({ byScope: {} });
  vi.clearAllMocks();
  window.getSelection()?.removeAllRanges();
  useDocModeStore.setState({ activeBySession: {}, workingBySession: {}, diffViewBySession: {} });
  storeRef.current = { activeSessionId: null };
  pendingTaskRef.current = null;
  storeListeners.clear();
  availableAgentsRef.current = [agent];
  agentsSettledRef.current = true;
  platformWorkspace.slug = "acme";
  layout.width = DESKTOP;
  lastMessageListProps.current = null;
  mockArchiveOutcome.current = { moved: false };
  mockArchiveSession.mockResolvedValue(true);
  mockHasMessages.current = false;
  mockCurrentSession.current = null;
});

describe("ChatPage URL synchronization", () => {
  it.each(["/globex/issues", "/acme/issues"])(
    "does not redirect back to chat when the retained page observes %s",
    (pathname) => {
      const { replace, rerender } = renderPage("session=session-1");
      expect(storeRef.current.activeSessionId).toBe("session-1");
      expect(mockChatContextItems).toHaveBeenLastCalledWith("ws-1", true);
      mockSetActiveSession.mockClear();

      // App Router can retain the outgoing page after the shared navigation
      // adapter has already published the destination URL.
      rerender({ pathname, search: "" });

      expect(mockChatContextItems).toHaveBeenLastCalledWith("ws-1", false);
      expect(replace).not.toHaveBeenCalled();
      expect(mockSetActiveSession).not.toHaveBeenCalled();
    },
  );

  it.each([null, "session-3"])(
    "does not write the rehydrated session %s into the outgoing workspace's URL",
    (sessionId) => {
      const { replace, rerender } = renderPage("session=session-1");
      rerender({ pathname: "/globex/issues" });
      mockSetActiveSession.mockClear();
      replace.mockClear();

      act(() => {
        mockSetActiveSession(sessionId);
      });

      expect(storeRef.current.activeSessionId).toBe(sessionId);
      expect(mockSetActiveSession).toHaveBeenCalledTimes(1);
      expect(replace).not.toHaveBeenCalled();
    },
  );

  it.each([null, "session-3"])(
    "ignores rehydration to %s before the destination pathname commits",
    (sessionId) => {
      const { replace } = renderPage("session=session-1");
      mockSetActiveSession.mockClear();

      // The incoming layout can rehydrate the shared store while the
      // outgoing page's navigation adapter still reports /acme/chat.
      platformWorkspace.slug = "globex";
      act(() => {
        mockSetActiveSession(sessionId);
      });

      expect(storeRef.current.activeSessionId).toBe(sessionId);
      expect(mockSetActiveSession).toHaveBeenCalledTimes(1);
      expect(replace).not.toHaveBeenCalled();
    },
  );

  it("resumes synchronization when returning to the same chat URL", () => {
    const { replace, rerender } = renderPage("session=session-1");
    rerender({ pathname: "/globex/issues", search: "session=session-1" });
    act(() => {
      mockSetActiveSession("session-2");
    });
    replace.mockClear();
    mockSetActiveSession.mockClear();

    rerender({ pathname: "/acme/chat" });

    expect(mockSetActiveSession).toHaveBeenCalledWith("session-1");
    expect(storeRef.current.activeSessionId).toBe("session-1");
    expect(replace).not.toHaveBeenCalled();
  });

  it("mirrors thread selection and clearing while the chat route is current", () => {
    const { replace } = renderPage("session=session-1");

    act(() => {
      mockSetActiveSession("session-2");
    });
    expect(replace).toHaveBeenLastCalledWith("/acme/chat?session=session-2");

    act(() => {
      mockSetActiveSession(null);
    });
    expect(replace).toHaveBeenLastCalledWith("/acme/chat");
  });

  it.each(["pathname", "rehydration"])(
    "does not consume a pending agent link after workspace switching starts via %s",
    (transition) => {
      availableAgentsRef.current = [];
      agentsSettledRef.current = false;
      const { replace, rerender } = renderPage("agent=agent-1");

      availableAgentsRef.current = [agent];
      agentsSettledRef.current = true;
      if (transition === "rehydration") platformWorkspace.slug = "globex";
      rerender({
        pathname: transition === "pathname" ? "/globex/chat" : "/acme/chat",
      });

      expect(mockStartNewChat).not.toHaveBeenCalled();
      expect(mockToastError).not.toHaveBeenCalled();
      expect(replace).not.toHaveBeenCalled();
    },
  );
});

describe("ChatPage ?agent= deep link", () => {
  it("starts a new chat with the linked agent and strips the param", () => {
    const { replace } = renderPage("agent=agent-1");
    expect(mockStartNewChat).toHaveBeenCalledTimes(1);
    expect(mockStartNewChat).toHaveBeenCalledWith(agent);
    expect(replace).toHaveBeenCalledWith("/acme/chat");
    // composingNew opened the conversation pane instead of the neutral prompt.
    expect(screen.getByText("chat-input")).toBeInTheDocument();
  });

  it("keeps the explicit project for a new chat without attaching it to the previous session", () => {
    const {replace} = renderPage("agent=agent-1&project=project-2");
    expect(mockStartNewChat).toHaveBeenCalledWith(agent,"project-2");
    expect(replace).toHaveBeenCalledWith("/acme/chat");
  });

  it("consumes the intent only once even while the param is still in the URL", () => {
    // navigation.replace is async in real adapters — the param outlives the
    // consuming render. The real controller also allocates a fresh
    // availableAgents array every render (it filters), so the effect re-runs;
    // only the consumed-intent guard stops a second chat from starting.
    const { rerender } = renderPage("agent=agent-1");
    availableAgentsRef.current = [agent];
    rerender();
    expect(mockStartNewChat).toHaveBeenCalledTimes(1);
  });

  it("stays pending without a toast while the agent/member queries load", () => {
    availableAgentsRef.current = [];
    agentsSettledRef.current = false;
    const { replace } = renderPage("agent=agent-1");
    expect(mockStartNewChat).not.toHaveBeenCalled();
    expect(mockToastError).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
  });

  it("waits for the agent list to resolve before consuming the intent", () => {
    availableAgentsRef.current = [];
    agentsSettledRef.current = false;
    const { replace, rerender } = renderPage("agent=agent-1");
    expect(mockStartNewChat).not.toHaveBeenCalled();
    availableAgentsRef.current = [agent];
    agentsSettledRef.current = true;
    rerender();
    expect(mockStartNewChat).toHaveBeenCalledWith(agent);
    expect(replace).toHaveBeenCalledWith("/acme/chat");
  });

  it("toasts and strips the param once the list settles without the agent", () => {
    // Revoked access, archived agent, or a bad id: a settled miss must
    // explain itself and consume the intent so a later refetch that surfaces
    // the agent cannot auto-start a chat without a fresh click.
    const { replace, rerender } = renderPage("agent=other-agent");
    expect(mockStartNewChat).not.toHaveBeenCalled();
    expect(mockToastError).toHaveBeenCalledWith(NO_ACCESS_MSG);
    expect(replace).toHaveBeenCalledWith("/acme/chat");
    expect(screen.queryByText("chat-input")).not.toBeInTheDocument();
    rerender();
    expect(mockToastError).toHaveBeenCalledTimes(1);
  });

  it("lets an explicit thread selection supersede a still-pending intent", () => {
    // Deferred-intent race (review P1): the user picks a thread while the
    // agent/member queries are still loading; when they settle, the stale
    // deep link must NOT fire and clobber that selection.
    availableAgentsRef.current = [];
    agentsSettledRef.current = false;
    const { replace, rerender } = renderPage("agent=agent-1");
    fireEvent.click(screen.getByRole("button", { name: "select-thread" }));
    availableAgentsRef.current = [agent];
    agentsSettledRef.current = true;
    rerender();
    expect(mockStartNewChat).not.toHaveBeenCalled();
    expect(mockToastError).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
  });

  it("opens the compose pane under StrictMode with a persisted previous session", () => {
    // StrictMode replays mount effects with render-captured values (review
    // P2): the composingNew reset must read the LIVE store value, or the
    // stale persisted session re-closes the pane the intent just opened —
    // while the consumed-intent guard rightly refuses to fire again.
    storeRef.current = { activeSessionId: "old-session" };
    const { replace } = renderPage("agent=agent-1", { strict: true });
    expect(mockStartNewChat).toHaveBeenCalledTimes(1);
    expect(replace).toHaveBeenCalledWith("/acme/chat");
    expect(screen.getByText("chat-input")).toBeInTheDocument();
  });
});

describe("ChatPage responsive layout", () => {
  const SELECT_PROMPT = "Pick a conversation, or start a new one with +";

  it.each([
    { width: DESKTOP, previousSession: null },
    { width: FOLD_INNER_PORTRAIT, previousSession: null },
    { width: DESKTOP, previousSession: "previous-chat" },
  ])("restores a quoted new-discussion draft on a fresh page: %j", ({ width, previousSession }) => {
    layout.width = width;
    storeRef.current = { activeSessionId: previousSession };
    useChatReferenceDraftStore.getState().add(JSON.stringify(["ws-1", null]), {
      id: "new-discussion-reference", label: "Original answer", content: "Original continuation snapshot",
      messageSource: { workspaceId: "ws-1", sessionId: "original-chat", messageId: "original-message", role: "assistant", createdAt: "2026-11-15T13:00:00Z" },
    });
    renderPage("");
    expect(screen.getByText("chat-input")).toBeVisible();
    expect(screen.getByText(/Original continuation snapshot/)).toBeVisible();
    expect(screen.queryByRole("button", { name: "select-thread" }) !== null).toBe(width === DESKTOP);
  });
  it.each([DESKTOP, FOLD_INNER_PORTRAIT])(
    "gives the new-chat welcome area the remaining space above the composer at %spx",
    (width) => {
      layout.width = width;
      renderPage("agent=agent-1");

      const welcome = screen.getByRole("heading", { name: "Chat with Lambda" })
        .closest('[data-slot="chat-draft-hero"]');
      expect(welcome).toHaveClass("flex-1", "min-h-0");
      expect(welcome).not.toContainElement(screen.getByText("chat-input"));
    },
  );

  it("folds to a single column on a foldable's inner screen held upright", () => {
    // Below the compact breakpoint, with nothing open, the page spends the
    // whole width on the thread list instead of an empty conversation pane.
    layout.width = FOLD_INNER_PORTRAIT;
    renderPage("");

    expect(
      screen.getByRole("button", { name: "select-thread" }),
    ).toBeInTheDocument();
    expect(screen.queryByText(SELECT_PROMPT)).not.toBeInTheDocument();
  });

  it("gives the open conversation the whole upright inner screen", () => {
    // Opening a thread replaces the list, so the way back has to travel with
    // the conversation — same trip the phone layout already had.
    layout.width = FOLD_INNER_PORTRAIT;
    // The page reconciles the store against `?session=`, so the open thread has
    // to be in the URL too — otherwise the sync effect closes it.
    storeRef.current = { activeSessionId: "session-1" };
    renderPage("session=session-1");

    expect(
      screen.queryByRole("button", { name: "select-thread" }),
    ).not.toBeInTheDocument();
    expect(screen.getByText("chat-input")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Chat" })).toBeInTheDocument();
  });

  it.each([TABLET, FOLD_INNER_LANDSCAPE])("keeps both panes at %spx", (width) => {
    // 768px is the first width that keeps two panes. The nav auto-collapses
    // there instead (see the sidebar), so the thread list stays on screen next
    // to an open conversation.
    layout.width = width;
    storeRef.current = { activeSessionId: "session-1" };
    renderPage("session=session-1");

    expect(
      screen.getByRole("button", { name: "select-thread" }),
    ).toBeInTheDocument();
    expect(screen.getByText("chat-input")).toBeInTheDocument();
  });
});


describe("ChatPage document conversation", () => {
  it.each(["queued", "dispatched", "waiting_local_directory", "deferred", undefined])(
    "clears the document editing indicator when execution changes from running to %s",
    async (status) => {
      useDocModeStore.getState().openDoc("session-1", { kind: "issue", id: "issue-doc", label: "Plan" });
      pendingTaskRef.current = { task_id: "task-1", status: "running" };
      const { rerender } = renderPage("session=session-1");
      expect(await screen.findByText(enChat.doc_mode.working)).toBeInTheDocument();

      pendingTaskRef.current = { task_id: "task-1", status };
      rerender();
      await waitFor(() => expect(screen.queryByText(enChat.doc_mode.working)).not.toBeInTheDocument());
      expect(screen.getByText("Document passage")).toBeInTheDocument();
      expect(useDocModeStore.getState().activeBySession["session-1"]?.id).toBe("issue-doc");
    },
  );

  it("adds the open document to the same conversation input without closing its body", async () => {
    useDocModeStore.getState().openDoc("session-1", { kind: "issue", id: "issue-doc", label: "Plan" });
    const { rerender } = renderPage("session=session-1");
    expect(await screen.findByText("Document passage")).toBeInTheDocument();
    expect(screen.getByText("chat-input")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: enChat.doc_mode.add_to_chat }));
    expect(screen.getByText(/```text/)).toHaveTextContent("Document passage");
    expect(screen.getByRole("button", { name: enChat.doc_mode.close })).toBeInTheDocument();
    expect(useDocModeStore.getState().activeBySession["session-1"]?.id).toBe("issue-doc");
    rerender({ search: "session=session-2" });
    expect(screen.queryByText(/```text/)).not.toBeInTheDocument();
    rerender({ search: "session=session-1" });
    expect(screen.getByText(/```text/)).toHaveTextContent("Document passage");
    fireEvent.click(screen.getByRole("button", { name: enChat.doc_mode.close }));
    expect(screen.getByText(/```text/)).toHaveTextContent("Document passage");
    act(() => useDocModeStore.getState().openDoc("session-1", { kind: "issue", id: "issue-doc", label: "Plan" }));
    expect(screen.getByText("Document passage")).toBeInTheDocument();
  });
  it("adds a selected passage through the real document surface", async () => {
    useDocModeStore.getState().openDoc("session-1", { kind: "issue", id: "issue-doc", label: "Plan" });
    renderPage("session=session-1");
    const passage = await screen.findByText("Document passage");
    const text = passage.firstChild;
    if (!text) throw new Error("Missing document text node");
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, 8);
    range.getBoundingClientRect = () => new DOMRect(20, 20, 80, 20);
    window.getSelection()?.removeAllRanges();
    window.getSelection()?.addRange(range);
    fireEvent.mouseUp(passage);
    const buttons = screen.getAllByText(enChat.doc_mode.add_to_chat);
    const selectionButton = buttons[1];
    if (!selectionButton) throw new Error("Missing selection action");
    fireEvent.click(selectionButton);
    await waitFor(() => expect(screen.getByText(/```text/)).toHaveTextContent("Document"));
    expect(screen.getByText(/```text/)).not.toHaveTextContent("Document passage");
    expect(screen.getByText("Document passage")).toBeInTheDocument();
  });

});

describe("ChatPage archive and session transitions", () => {
  it("opens an initial deep-linked session with revealKey and no directional transition", () => {
    mockHasMessages.current = true;
    storeRef.current = { activeSessionId: "session-1" };
    renderPage("session=session-1");

    const list = screen.getByTestId("chat-message-list");
    expect(list).toHaveAttribute("data-reveal-key", "session-1");
    expect(list).toHaveAttribute("data-enter-transition", "");
  });

  it("keeps the current conversation when archiving is pending or rejected", async () => {
    mockHasMessages.current = true;
    storeRef.current = { activeSessionId:"session-1" };
    let finish!: (confirmed: boolean) => void;
    mockArchiveSession.mockImplementationOnce(() => new Promise<boolean>((resolve) => { finish=resolve }));
    renderPage("session=session-1");
    fireEvent.click(screen.getByRole("button", { name:"archive-active-thread" }));
    expect(mockAdvanceSelectionAfterArchive).not.toHaveBeenCalled();
    await act(async () => { finish(false) });
    expect(mockAdvanceSelectionAfterArchive).not.toHaveBeenCalled();
    expect(screen.getByTestId("chat-message-list")).toHaveAttribute("data-reveal-key","session-1");
  });

  it("applies the 'next' transition when archiving advances to the following thread", async () => {
    mockHasMessages.current = true;
    storeRef.current = { activeSessionId: "session-1" };
    mockArchiveOutcome.current = {
      moved: true,
      targetSessionId: "session-2",
      direction: "next",
    };
    renderPage("session=session-1");

    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "archive-active-thread" })); });

    expect(mockAdvanceSelectionAfterArchive).toHaveBeenCalledTimes(1);
    expect(mockArchiveSession).toHaveBeenCalledWith("session-1");
    const list = screen.getByTestId("chat-message-list");
    expect(list).toHaveAttribute("data-reveal-key", "session-2");
    expect(list).toHaveAttribute("data-enter-transition", "next");
  });

  it("applies the 'prev' transition when archiving the last thread falls back upward", async () => {
    mockHasMessages.current = true;
    storeRef.current = { activeSessionId: "session-3" };
    mockArchiveOutcome.current = {
      moved: true,
      targetSessionId: "session-2",
      direction: "prev",
    };
    renderPage("session=session-3");

    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "archive-active-thread" })); });

    const list = screen.getByTestId("chat-message-list");
    expect(list).toHaveAttribute("data-reveal-key", "session-2");
    expect(list).toHaveAttribute("data-enter-transition", "prev");
  });

  it("fades in the neutral select prompt when archiving the only thread on desktop", async () => {
    mockHasMessages.current = true;
    storeRef.current = { activeSessionId: "session-only" };
    mockArchiveOutcome.current = {
      moved: true,
      targetSessionId: null,
      direction: null,
    };
    renderPage("session=session-only");

    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "archive-active-thread" })); });

    const prompt = screen.getByText("Pick a conversation, or start a new one with +");
    expect(prompt.parentElement?.className).toContain("animate-chat-enter-fade");
  });

  describe("under reduced motion", () => {
    async function archiveOnlyThread() {
      mockHasMessages.current = true;
      storeRef.current = { activeSessionId: "session-only" };
      mockArchiveOutcome.current = { moved: true, targetSessionId: null, direction: null };
      renderPage("session=session-only");
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: "archive-active-thread" })); });
      return screen.getByText("Pick a conversation, or start a new one with +").parentElement!;
    }
    afterEach(() => {
      useAppearanceStore.getState().reset();
      vi.unstubAllGlobals();
    });

    it("shows the select prompt at once with the Appearance Reduce motion switch", async () => {
      useAppearanceStore.getState().set({ reduceMotion: true });
      expect((await archiveOnlyThread()).className).not.toMatch(/animate-chat-enter/);
    });

    it("shows the select prompt at once with the system reduced-motion setting", async () => {
      vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
        matches: query === "(prefers-reduced-motion: reduce)",
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })));
      expect((await archiveOnlyThread()).className).not.toMatch(/animate-chat-enter/);
    });
  });

  it("applies a gentle fade when selecting another thread directly", () => {
    mockHasMessages.current = true;
    storeRef.current = { activeSessionId: "session-1" };
    mockSelectSession.mockImplementationOnce((s: { id: string }) => {
      mockSetActiveSession(s.id);
    });
    renderPage("session=session-1");

    fireEvent.click(screen.getByRole("button", { name: "select-thread" }));

    const list = screen.getByTestId("chat-message-list");
    expect(list).toHaveAttribute("data-reveal-key", "session-9");
    expect(list).toHaveAttribute("data-enter-transition", "fade");
  });

  it("returns to the thread list without advancing when archiving in compact layout", async () => {
    layout.width = FOLD_INNER_PORTRAIT;
    mockHasMessages.current = true;
    mockCurrentSession.current = { id: "session-1", agent_id: "agent-1" };
    storeRef.current = { activeSessionId: "session-1" };
    renderPage("session=session-1");

    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "archive-from-header" })); });

    expect(mockSetActiveSession).toHaveBeenCalledWith(null);
    expect(mockArchiveSession).toHaveBeenCalledWith("session-1");
    expect(mockAdvanceSelectionAfterArchive).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "select-thread" })).toBeInTheDocument();
  });

  it("opens straight into the ready composer on ?new=1 and strips the query param", () => {
    const { replace } = renderPage("new=1");
    expect(replace).toHaveBeenCalledWith("/acme/chat");
    expect(screen.getByText("chat-input")).toBeInTheDocument();
  });
});

describe("ChatPage across multica_v1", () => {
  function renderInShell(v1Enabled: boolean, search = "") {
    const replace = vi.fn();
    const navigation: NavigationAdapter = {
      push: vi.fn(),
      replace,
      back: vi.fn(),
      pathname: "/acme/chat",
      searchParams: new URLSearchParams(search),
      hash: "",
      getShareableUrl: (path) => path,
    };
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = render(
      <QueryClientProvider client={qc}>
        <I18nProvider locale="en" resources={TEST_RESOURCES}>
          <NavigationProvider value={navigation}>
            <SidebarProvider>
              <AppShellProvider v1Enabled={v1Enabled}>
                <ChatPage />
              </AppShellProvider>
            </SidebarProvider>
          </NavigationProvider>
        </I18nProvider>
      </QueryClientProvider>,
    );
    return { ...view, replace };
  }

  afterEach(() => {
    localStorage.clear();
  });

  it("returns a bare Chat link to the last open chat under multica_v1", () => {
    storeRef.current = { activeSessionId: "session-1" };
    const { replace } = renderInShell(true);
    expect(storeRef.current.activeSessionId).toBe("session-1");
    expect(replace).toHaveBeenCalledWith("/acme/chat?session=session-1");
  });

  it("waits for a choice when a bare link has no chat to return to", () => {
    const { replace } = renderInShell(true);
    expect(storeRef.current.activeSessionId).toBeNull();
    expect(replace).not.toHaveBeenCalled();
    expect(screen.queryByText("chat-input")).toBeNull();
  });

  it.each(["agent=agent-1", "new=1"])("starts fresh on ?%s despite a last open chat", (search) => {
    storeRef.current = { activeSessionId: "session-1" };
    const { replace } = renderInShell(true, search);
    expect(storeRef.current.activeSessionId).toBeNull();
    expect(replace).not.toHaveBeenCalledWith("/acme/chat?session=session-1");
    expect(screen.getByText("chat-input")).toBeInTheDocument();
  });

  it("keeps the bare link's empty selection in the classic layout", () => {
    storeRef.current = { activeSessionId: "session-1" };
    renderInShell(false);
    expect(storeRef.current.activeSessionId).toBeNull();
  });

  it("shows the thread list by default", () => {
    const { container } = renderInShell(true, "session=session-1");
    const column = container.querySelector("[data-slot='list-column']");
    expect(column).toHaveAttribute("data-state", "expanded");
  });

  it("keeps reading and writing list_column_width when multica_v1 is disabled", () => {
    localStorage.clear();
    localStorage.setItem("list_column_width", "424");

    const { container } = renderInShell(false);
    const wrapper = container.querySelector<HTMLElement>("[data-slot='sidebar-wrapper']")!;
    const column = container.querySelector<HTMLElement>("[data-slot='list-column']")!;
    const handle = container.querySelector<HTMLElement>("[data-slot='space-panel-resize']")!;

    expect(column).toHaveClass("w-[min(var(--list-column-width),40vw)]");
    expect(wrapper.style.getPropertyValue("--list-column-width")).toBe("424px");

    vi.spyOn(column, "getBoundingClientRect").mockReturnValue({ width: 424 } as DOMRect);
    fireEvent.pointerDown(handle, { button: 0, isPrimary: true, pointerId: 11, clientX: 424 });
    act(() => {
      document.dispatchEvent(new PointerEvent("pointermove", { pointerId: 11, clientX: 450 }));
    });
    act(() => {
      document.dispatchEvent(new PointerEvent("pointerup", { pointerId: 11, clientX: 450 }));
    });

    expect(localStorage.getItem("list_column_width")).toBe("450");
    expect(localStorage.getItem("chat_list_width")).toBeNull();
    expect(wrapper.style.getPropertyValue("--list-column-width")).toBe("450px");
  });

  it("reads and writes chat_list_width independently when multica_v1 is enabled", () => {
    localStorage.clear();
    localStorage.setItem("list_column_width", "424");

    const { container } = renderInShell(true);

    const wrapper = container.querySelector<HTMLElement>("[data-slot='sidebar-wrapper']")!;
    const column = container.querySelector<HTMLElement>("[data-slot='list-column']")!;
    const handle = container.querySelector<HTMLElement>("[data-slot='space-panel-resize']")!;

    expect(column).toHaveClass("w-[min(var(--chat-list-width),40vw)]");
    expect(wrapper.style.getPropertyValue("--chat-list-width")).toBe("320px");

    vi.spyOn(column, "getBoundingClientRect").mockReturnValue({ width: 320 } as DOMRect);
    fireEvent.pointerDown(handle, { button: 0, isPrimary: true, pointerId: 12, clientX: 320 });
    act(() => {
      document.dispatchEvent(new PointerEvent("pointermove", { pointerId: 12, clientX: 390 }));
    });
    act(() => {
      document.dispatchEvent(new PointerEvent("pointerup", { pointerId: 12, clientX: 390 }));
    });

    expect(localStorage.getItem("chat_list_width")).toBe("390");
    expect(localStorage.getItem("list_column_width")).toBe("424");
    expect(wrapper.style.getPropertyValue("--chat-list-width")).toBe("390px");
    expect(wrapper.style.getPropertyValue("--list-column-width")).toBe("424px");
  });
});
