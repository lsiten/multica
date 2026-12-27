// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nProvider } from "@multica/core/i18n/react";
import { focusManager, onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import enCommon from "../../locales/en/common.json";
import enChat from "../../locales/en/chat.json";
import enProjects from "../../locales/en/projects.json";
import { createAuthStore, registerAuthStore, useAuthStore } from "@multica/core/auth";
import { ApiClient, api, setApiInstance } from "@multica/core/api";
import type { WorkspaceHandoffRequest } from "@multica/core/types/workspace-handoff";
import {
  useDocModeStore,
  useWorkspaceFileOperationStore,
  useWorkspaceHandoffAttemptStore,
} from "@multica/core/chat";
import {
  pagedReviewRequestSchema,
  parsePagedReviewResponse,
  type PagedReviewInput,
} from "@multica/core/types/local-review-pages";
import { useLocalDirectoryStore } from "@multica/core/chat/local-directory-store";
import { runtimeListOptions } from "@multica/core/runtimes/queries";
import type { ChatSessionFilesResponse, Issue, RuntimeDevice } from "@multica/core/types";
import { onIssueUpdated } from "@multica/core/issues/ws-updaters";
import { workspaceKeys } from "@multica/core/workspace/queries";
import { IssuePeekActionsContext } from "../../issues/surface/peek-context";
import { NavigationProvider } from "../../navigation";
import { ChatProjectPanel } from "./chat-project-panel";
import { refreshWorkspaceFileListings } from "./workspace-directory-refresh";

const TEST_RESOURCES = { en: { common: enCommon, chat: enChat, projects: enProjects } };
const listIssues = vi.hoisted(() => vi.fn<typeof import("@multica/core/api").api.listIssues>());
const listFilesByProject = vi.hoisted(() => ({
  calls: undefined as (string | null | undefined)[] | undefined,
}));
const projectFileApi = vi.hoisted(() => ({
  getWorkspaceFileOperationCapabilities: vi.fn(),
  reviewPage: vi.fn<(input: PagedReviewInput) => Promise<unknown> | undefined>(),
}));

const handoffApi = vi.hoisted(() => ({
  listProjects: vi.fn(),
  listProjectResources: vi.fn(),
  listRuntimes: vi.fn(),
  startWorkspaceHandoff: vi.fn<typeof import("@multica/core/api").api.startWorkspaceHandoff>(),
  completeWorkspaceHandoffMove: vi.fn<typeof import("@multica/core/api").api.completeWorkspaceHandoffMove>(),
  getWorkspaceHandoff: vi.fn<typeof import("@multica/core/api").api.getWorkspaceHandoff>(),
  cancelWorkspaceHandoff: vi.fn<typeof import("@multica/core/api").api.cancelWorkspaceHandoff>(),
}));

vi.mock("@multica/core/api", async (importOriginal) => {
  const real = await importOriginal<typeof import("@multica/core/api")>();
  return {
    ...real,
    api: {
      listIssues,
      getWorkspaceFileOperationCapabilities: projectFileApi.getWorkspaceFileOperationCapabilities,
      resolveWorkspaceItem: (...args: Parameters<typeof real.api.resolveWorkspaceItem>) =>
        real.getApi().resolveWorkspaceItem(...args),
      ...handoffApi,
    },
  };
});

// The file list reads the chat session's server projection (not client recent
// context). A hoisted mutable mock steers the session files, the project
// title, the workspace files the review transport returns, and the project's
// configured repos, so the same list renders after a refresh or on another
// device (which would not carry client recent context).
const session = vi.hoisted(() => ({
  current: {
    files: { workspace_id: "ws-1", attachments: [], tasks: [], repos: [] } as ChatSessionFilesResponse,
    projectTitle: "",
    hasProject: false,
    entries: [] as Array<{ path: string; size: number; directory: boolean; file_id?: string }>,
    contents: {} as Record<string, string>,
    entriesByPath: {} as Record<string, Array<{ path: string; size: number; directory: boolean }>>,
    shallow: false,
    errorsByRelativePath: {} as Record<string, Error>,
    entriesByRelativePath: {} as Record<string, Array<{ path: string; size: number; directory: boolean }>>,
    directoryRequests: [] as string[],
    pageEntries: {} as Record<
      string,
      {
        entries: Array<{ path: string; size: number; directory: boolean }>;
        next_offset: number;
        has_more: boolean;
      }
    >,
    pageRequests: [] as string[],
    workspaceErrorByPath: {} as Record<string, Error>,
    workspaceError: null as Error | null,
    error: null as Error | null,
  },
}));

vi.mock("@multica/core/chat/queries", async () => {
  const actual = await vi.importActual<typeof import("@multica/core/chat/queries")>(
    "@multica/core/chat/queries",
  );
  return {
    ...actual,
    chatSessionFilesOptions: (
      wsId: string,
      sessionId: string,
      projectId?: string | null,
      includeAttachments?: boolean,
    ) => ({
      queryKey: listFilesByProject.calls
        ? actual.chatKeys.sessionFiles(wsId, sessionId, projectId, includeAttachments)
        : (["chat", wsId, "session-files", sessionId] as const),
      queryFn: () => {
        listFilesByProject.calls?.push(projectId);
        return session.current.error
          ? Promise.reject(session.current.error)
          : Promise.resolve(session.current.files);
      },
      enabled: !!wsId && !!sessionId,
      staleTime: 15_000,
    }),
  };
});

vi.mock("@multica/core/projects/queries", async () => {
  const actual = await vi.importActual<typeof import("@multica/core/projects/queries")>(
    "@multica/core/projects/queries",
  );
  return {
    ...actual,
    projectDetailOptions: (wsId: string, id: string) => ({
      queryKey: ["projects", wsId, "detail", id] as const,
      queryFn: () =>
        Promise.resolve({ id, workspace_id: wsId, title: session.current.projectTitle } as never),
    }),
  };
});

vi.mock("../../platform/local-review-pages", async () => {
  const actual = await vi.importActual<typeof import("../../platform/local-review-pages")>(
    "../../platform/local-review-pages",
  );
  return {
    ...actual,
    requestReviewPage: (request: PagedReviewInput) => {
      const projectPage = projectFileApi.reviewPage(request);
      if (projectPage) return projectPage;
      if (request.action === "file_content")
        return Promise.resolve({
          path: request.relative_path,
          content: {
            encoding: "utf8",
            text: session.current.contents[request.relative_path ?? ""] ?? "",
            has_more: false,
          },
        });
      if (session.current.shallow) {
        const relative = request.relative_path ?? ".";
        session.current.directoryRequests.push(relative);
        const key = `${relative}:${request.offset ?? 0}`;
        session.current.pageRequests.push(key);
        const page = session.current.pageEntries[key];
        if (page)
          return Promise.resolve({ path: request.path ?? ".", recursive: false, truncated: false, ...page });
        if (session.current.errorsByRelativePath[relative])
          return Promise.reject(session.current.errorsByRelativePath[relative]);
        return Promise.resolve({
          path: request.path ?? ".",
          recursive: false,
          entries: session.current.entriesByRelativePath[relative] ?? [],
          next_offset: 2,
          has_more: false,
          truncated: false,
        });
      }
      return (session.current.workspaceErrorByPath[request.path ?? ""] ?? session.current.workspaceError)
        ? Promise.reject(
            session.current.workspaceErrorByPath[request.path ?? ""] ?? session.current.workspaceError,
          )
        : Promise.resolve({
            path: request.path ?? ".",
            entries: session.current.entriesByPath[request.path ?? ""] ?? session.current.entries,
          });
    },
  };
});

vi.mock("./chat-changes-panel", () => ({
  ChatChangesPanel: () => <div data-testid="git-changes-panel">Git changes</div>,
}));

it("opens a body match under its actual directory identity even when its filename does not match", async () => {
  session.current.contents = { "src/app.ts": "intro\nUnique body phrase" };
  renderList(newClient());
  const user = userEvent.setup();
  await user.selectOptions(await screen.findByRole("combobox", { name: "Search in" }), "content");
  await user.type(screen.getByRole("textbox", { name: "Filter files" }), "unique body");
  const result = await screen.findByRole("button", { name: /src\/app\.ts:2\s*Unique body phrase/ });
  await user.click(result);
  expect(useDocModeStore.getState().activeBySession["session-1"]).toMatchObject({
    kind: "workspace_file",
    taskId: "task-1",
    runtimeId: "rt-1",
    workDir: "/work",
    relativePath: "src/app.ts",
  });
  expect(useDocModeStore.getState().locationBySession["session-1"]).toMatchObject({
    offset: 6,
    line: 2,
    text: "Unique body",
  });
});

function newClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

function fileList(queryClient: QueryClient, wsId = "ws-1", sessionId = "session-1", onCloseFiles?: () => void) {
  return (
    <QueryClientProvider client={queryClient}>
      <I18nProvider locale="en" resources={TEST_RESOURCES}>
        <NavigationProvider
          value={{
            push: vi.fn(),
            replace: vi.fn(),
            back: vi.fn(),
            pathname: "/chat",
            searchParams: new URLSearchParams(),
            hash: "",
            getShareableUrl: (path) => path,
          }}
        >
          <ChatProjectPanel wsId={wsId} sessionId={sessionId} onCloseFiles={onCloseFiles} />
        </NavigationProvider>
      </I18nProvider>
    </QueryClientProvider>
  );
}

function renderList(queryClient: QueryClient) {
  return render(fileList(queryClient));
}

beforeEach(() => {
  listFilesByProject.calls = undefined;
  listIssues.mockReset().mockResolvedValue({ issues: [], total: 0 });
  Object.values(handoffApi).forEach((mock) => mock.mockReset());
  projectFileApi.getWorkspaceFileOperationCapabilities.mockReset();
  projectFileApi.reviewPage.mockReset();
  useWorkspaceFileOperationStore.setState({ pending: {} });
  useWorkspaceHandoffAttemptStore.setState({}, true);
  registerAuthStore(
    createAuthStore({ api, storage: { getItem: () => null, setItem: () => {}, removeItem: () => {} } }),
  );
  useDocModeStore.setState({
    activeBySession: {},
    draftsByDocument: {},
    workingBySession: {},
    diffViewBySession: {},
  });
  useLocalDirectoryStore.setState({ byScope: {} });
  session.current = {
    files: {
      workspace_id: "ws-1",
      project_id: "proj-1",
      attachments: [
        { id: "att-1", filename: "report.pdf", url: "", content_type: "application/pdf" } as never,
      ],
      tasks: [{ id: "task-1", runtime_id: "rt-1", work_dir: "/work", created_at: "2026-01-01" } as never],
      repos: [],
    },
    projectTitle: "Acme",
    hasProject: true,
    entries: [{ path: "src/app.ts", size: 10, directory: false }],
    contents: {},
    entriesByPath: {},
    pageEntries: {},
    pageRequests: [],
    shallow: false,
    entriesByRelativePath: {},
    directoryRequests: [],
    errorsByRelativePath: {},
    workspaceErrorByPath: {},
    workspaceError: null,
    error: null,
  };
});

describe("ChatProjectPanel (session-driven, doc-mode entry B)", () => {
  it("uses the server-selected project from the first file projection", async () => {
    listFilesByProject.calls = [];
    session.current.files = { ...session.current.files, selected_project_id: "proj-1" };

    renderList(newClient());

    expect(await screen.findByText("Acme")).toBeInTheDocument();
    expect(listFilesByProject.calls).toEqual([undefined]);
  });

  it("does not fall back to the legacy project when selection is required", async () => {
    session.current.files = {
      ...session.current.files,
      project_id: "proj-legacy",
      selected_project_id: undefined,
      selection_required: true,
      projects: [
        {
          id: "proj-legacy",
          workspace_id: "ws-1",
          title: "Legacy project",
          role: "associated",
          reason: "chat_context",
          selectable: true,
        },
        {
          id: "proj-other",
          workspace_id: "ws-1",
          title: "Other project",
          role: "available",
          reason: "agent_binding",
          selectable: true,
        },
      ] as never,
    };

    renderList(newClient());

    expect(await screen.findByText(enChat.doc_file_list.select_project_hint)).toBeInTheDocument();
    expect(screen.queryByText("Acme")).not.toBeInTheDocument();
  });

  it("loads one page at a time for both the root and expanded folders", async () => {
    session.current.shallow = true;
    session.current.pageEntries = {
      ".:0": { entries: [{ path: "docs", directory: true, size: 0 }], next_offset: 100, has_more: true },
      ".:100": {
        entries: [{ path: "last.txt", directory: false, size: 0 }],
        next_offset: 101,
        has_more: false,
      },
      "docs:0": {
        entries: [{ path: "docs/first.md", directory: false, size: 0 }],
        next_offset: 100,
        has_more: true,
      },
      "docs:100": {
        entries: [{ path: "docs/last.md", directory: false, size: 0 }],
        next_offset: 101,
        has_more: false,
      },
    };
    const client = newClient();
    renderList(client);
    await screen.findByText("docs");
    expect(session.current.pageRequests).toEqual([".:0"]);
    fireEvent.click(screen.getByRole("button", { name: enChat.doc_file_list.load_more }));
    await screen.findByText("last.txt");
    fireEvent.click(screen.getByRole("button", { name: "docs" }));
    await screen.findByText("first.md");
    expect(session.current.pageRequests).toEqual([".:0", ".:100", "docs:0"]);
    fireEvent.click(screen.getByRole("button", { name: enChat.doc_file_list.load_more }));
    await screen.findByText("last.md");
    expect(session.current.pageRequests).toEqual([".:0", ".:100", "docs:0", "docs:100"]);

    session.current.pageEntries["docs:0"] = {
      entries: [{ path: "docs/fresh.md", directory: false, size: 0 }],
      next_offset: 1,
      has_more: false,
    };
    await act(async () => {
      await refreshWorkspaceFileListings(client, { queryKey: ["chat-workspace-files", "ws-1"] });
    });
    expect(await screen.findByText("fresh.md")).toBeInTheDocument();
    expect(screen.queryByText("last.md")).not.toBeInTheDocument();
    expect(screen.queryByText("last.txt")).not.toBeInTheDocument();
    expect(session.current.pageRequests.slice(4).sort()).toEqual([".:0", "docs:0"]);
    fireEvent.click(screen.getByRole("button", { name: enChat.doc_file_list.load_more }));
    await screen.findByText("last.txt");
    expect(session.current.pageRequests.at(-1)).toBe(".:100");
  });

  it.each(["remount", "focus", "reconnect"] as const)(
    "revalidates only the first root page when a stale directory returns through %s",
    async (resume) => {
      session.current.shallow = true;
      session.current.pageEntries = {
        ".:0": {
          entries: [{ path: "first.txt", directory: false, size: 0 }],
          next_offset: 100,
          has_more: true,
        },
        ".:100": {
          entries: [{ path: "later.txt", directory: false, size: 0 }],
          next_offset: 101,
          has_more: false,
        },
      };
      const client = newClient();
      const list = renderList(client);
      await screen.findByText("first.txt");
      fireEvent.click(screen.getByRole("button", { name: enChat.doc_file_list.load_more }));
      await screen.findByText("later.txt");
      expect(session.current.pageRequests).toEqual([".:0", ".:100"]);

      session.current.pageEntries[".:0"] = {
        entries: [{ path: "changed.txt", directory: false, size: 0 }],
        next_offset: 100,
        has_more: true,
      };
      act(() => {
        client.setQueriesData({ queryKey: ["chat-workspace-files", "ws-1"] }, (data) => data, {
          updatedAt: Date.now() - 61_000,
        });
      });
      try {
        if (resume === "remount") {
          list.unmount();
          renderList(client);
        } else if (resume === "focus") {
          act(() => focusManager.setFocused(false));
          act(() => focusManager.setFocused(true));
        } else {
          act(() => onlineManager.setOnline(false));
          act(() => onlineManager.setOnline(true));
        }
        await screen.findByText("changed.txt");
        expect(screen.queryByText("later.txt")).not.toBeInTheDocument();
        expect(session.current.pageRequests).toEqual([".:0", ".:100", ".:0"]);
        fireEvent.click(screen.getByRole("button", { name: enChat.doc_file_list.load_more }));
        await screen.findByText("later.txt");
        expect(session.current.pageRequests).toEqual([".:0", ".:100", ".:0", ".:100"]);
      } finally {
        focusManager.setFocused(undefined);
        onlineManager.setOnline(true);
      }
    },
  );

  it("restarts the pending first page of an expanded folder during refresh", async () => {
    session.current.shallow = true;
    session.current.pageEntries = {
      ".:0": { entries: [{ path: "docs", directory: true, size: 0 }], next_offset: 1, has_more: false },
    };
    const page = (name: string) => ({
      path: "/workspace",
      recursive: false,
      truncated: false,
      entries: [{ path: `docs/${name}`, directory: false, size: 0 }],
      next_offset: 1,
      has_more: false,
    });
    const initial = Promise.withResolvers<ReturnType<typeof page>>();
    let childRequests = 0;
    projectFileApi.reviewPage.mockImplementation((request: PagedReviewInput) => {
      if (request.relative_path !== "docs") return undefined;
      childRequests++;
      return childRequests === 1 ? initial.promise : Promise.resolve(page("fresh.md"));
    });
    const client = newClient();
    renderList(client);
    fireEvent.click(await screen.findByRole("button", { name: "docs" }));
    await waitFor(() => expect(childRequests).toBe(1));

    await act(async () => {
      const refreshed = refreshWorkspaceFileListings(client, { queryKey: ["chat-workspace-files", "ws-1"] });
      try {
        await waitFor(() => expect(childRequests).toBe(2));
      } finally {
        initial.resolve(page("stale.md"));
        await refreshed;
      }
    });
    expect(childRequests).toBe(2);
    expect(await screen.findByText("fresh.md")).toBeInTheDocument();
    expect(screen.queryByText("stale.md")).not.toBeInTheDocument();
  });

  it("searches unopened folders and later pages progressively until complete", async () => {
    session.current.shallow = true;
    session.current.pageEntries = {
      ".:0": {
        entries: [{ path: "first-needle.md", directory: false, size: 0 }],
        next_offset: 100,
        has_more: true,
      },
      ".:100": { entries: [{ path: "docs", directory: true, size: 0 }], next_offset: 101, has_more: false },
      "docs:0": {
        entries: [{ path: "docs/deep", directory: true, size: 0 }],
        next_offset: 1,
        has_more: false,
      },
      "docs/deep:0": {
        entries: [{ path: "docs/deep/last-needle.md", directory: false, size: 0 }],
        next_offset: 1,
        has_more: false,
      },
    };
    renderList(newClient());
    await screen.findByText("first-needle.md");
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "needle" } });
    await screen.findByText("first-needle.md");
    expect(screen.queryByText("last-needle.md")).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent(enChat.doc_file_list.searching);
    await screen.findByText("last-needle.md");
    await waitFor(() => expect(screen.queryByRole("status")).not.toBeInTheDocument());
    expect(session.current.pageRequests).toEqual([".:0", ".:0", ".:100", "docs:0", "docs/deep:0"]);
    fireEvent.click(screen.getByRole("button", { name: "docs" }));
    expect(screen.queryByText("last-needle.md")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "docs" }));
    expect(screen.getByText("last-needle.md")).toBeInTheDocument();
  });

  it("allows collapsing matching ancestors while a search remains active", async () => {
    renderList(newClient());
    await screen.findByText("src");
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "app" } });
    expect(await screen.findByText("app.ts")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "src" }));
    expect(screen.getByRole("button", { name: "src" })).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("app.ts")).not.toBeInTheDocument();
  });

  it("keeps sibling folders usable when a child listing fails and retries in place", async () => {
    session.current.shallow = true;
    session.current.entriesByRelativePath = {
      ".": [
        { path: "broken", size: 0, directory: true },
        { path: "sibling", size: 0, directory: true },
      ],
      broken: [{ path: "broken/fixed.md", size: 1, directory: false }],
    };
    session.current.errorsByRelativePath = { broken: new Error("temporary failure") };
    renderList(newClient());
    await userEvent.click(await screen.findByRole("button", { name: "broken" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(enChat.doc_file_list.load_failed);
    expect(screen.getByRole("button", { name: "sibling" })).toBeInTheDocument();
    session.current.errorsByRelativePath = {};
    await userEvent.click(screen.getByRole("button", { name: enChat.doc_file_list.retry }));
    expect(await screen.findByRole("button", { name: "fixed.md" })).toBeInTheDocument();
  });
  it("shows empty folders and reads only the folder the user expands", async () => {
    session.current.shallow = true;
    session.current.entriesByRelativePath = {
      ".": [
        { path: "00-项目管理", size: 0, directory: true },
        { path: "空目录", size: 0, directory: true },
      ],
      "00-项目管理": [{ path: "00-项目管理/计划.md", size: 1, directory: false }],
    };
    renderList(newClient());
    const folder = await screen.findByRole("button", { name: "00-项目管理" });
    expect(screen.getByRole("button", { name: "空目录" })).toBeInTheDocument();
    expect(session.current.directoryRequests).toEqual(["."]);
    await userEvent.click(folder);
    expect(await screen.findByRole("button", { name: "计划.md" })).toBeInTheDocument();
    expect(session.current.directoryRequests).toEqual([".", "00-项目管理"]);
  });

  function previewIssue(): Issue {
    return {
      id: "issue-preview",
      workspace_id: "ws-1",
      project_id: "proj-1",
      number: 1,
      identifier: "TEST-1",
      title: "Document to discuss",
      description: "body",
      status: "todo",
      status_category: "unstarted",
      priority: "none",
      assignee_type: null,
      assignee_id: null,
      creator_type: "member",
      creator_id: "member-1",
      parent_issue_id: null,
      position: 1,
      stage: null,
      start_date: null,
      due_date: null,
      metadata: {},
      properties: {},
      created_at: "2026-01-01",
      updated_at: "2026-01-01",
    };
  }

  it("opens an issue preview in the current chat while retaining its navigation link", async () => {
    const issue = previewIssue();
    listIssues.mockResolvedValue({ issues: [issue], total: 1 });
    renderList(newClient());
    await screen.findByText("Acme");
    fireEvent.click(screen.getByRole("tab", { name: enChat.doc_file_list.issues }));
    fireEvent.click(await screen.findByRole("button", { name: `${enChat.doc_mode.preview} ${issue.title}` }));
    expect(useDocModeStore.getState().activeBySession["session-1"]).toMatchObject({
      kind: "issue",
      id: issue.id,
      sessionId: "session-1",
      projectId: "proj-1",
      label: issue.title,
    });
    expect(screen.getByText(issue.title).closest("a")).toHaveAttribute("href", "/issues/TEST-1");
    expect(screen.queryByRole("button", { name: `${enChat.collaboration.edit_issue} ${issue.title}` })).toBeNull();
  });

  it("opens only an accessible project issue from the files drawer and keeps unsaved versions private", async () => {
    signInAsOwner();
    const issue = previewIssue();
    const elsewhere = { ...issue, id: "other", project_id: "other-project", title: "Different project" };
    listIssues.mockResolvedValue({ issues: [issue, elsewhere], total: 2 });
    const client = newClient();
    const members = workspaceKeys.members("ws-1");
    client.setQueryDefaults(members, { staleTime: Infinity });
    client.setQueryData(members, [{ workspace_id: "ws-1", user_id: "owner", role: "member" }]);
    const open = vi.fn();
    const closeFiles = vi.fn();
    render(
      <IssuePeekActionsContext.Provider value={{ open, close: vi.fn(), toggle: vi.fn(), publishColumns: vi.fn() }}>
        {fileList(client, "ws-1", "session-1", closeFiles)}
      </IssuePeekActionsContext.Provider>,
    );
    await screen.findByText("Acme");
    fireEvent.click(screen.getByRole("tab", { name: enChat.doc_file_list.issues }));
    const name = `${enChat.collaboration.edit_issue} ${issue.title}`;
    const edit = await screen.findByRole("button", { name });
    expect(screen.queryByRole("button", { name: `${enChat.collaboration.edit_issue} ${elsewhere.title}` })).toBeNull();
    const doc = { kind: "issue" as const, id: issue.id };
    act(() => useDocModeStore.getState().setDocumentDraft(doc, {
      kind: "version", content: "Personal notes", baseContent: "body", baseRevision: 1, contentType: "text/markdown",
    }));
    expect(edit).toHaveAttribute("aria-disabled", "true");
    expect(edit).toHaveAccessibleDescription(enChat.collaboration.finish_edit);
    fireEvent.click(edit);
    expect(open).not.toHaveBeenCalled();
    expect(closeFiles).not.toHaveBeenCalled();
    act(() => useDocModeStore.getState().clearDocumentDraft(doc));
    edit.focus();
    await userEvent.keyboard("{Enter}");
    expect(open).toHaveBeenCalledWith(issue.id, { origin: expect.anything() });
    expect(closeFiles).toHaveBeenCalledTimes(1);
    act(() => {
      client.setQueryData(members, [
        { workspace_id: "ws-1", user_id: "owner", role: "guest" },
        { workspace_id: "ws-2", user_id: "owner", role: "admin" },
        { workspace_id: "ws-1", user_id: "someone-else", role: "owner" },
      ]);
    });
    await waitFor(() => expect(screen.queryByRole("button", { name })).toBeNull());
  });

  it("requests open project issues and removes a blocked issue when it completes", async () => {
    // Given a completed issue and a blocked issue in the selected project.
    const blocked: Issue = {
      id: "blocked",
      workspace_id: "ws-1",
      project_id: "proj-1",
      number: 1,
      identifier: "TEST-1",
      title: "Awaiting input",
      description: null,
      status: "blocked",
      status_category: "started",
      priority: "none",
      assignee_type: null,
      assignee_id: null,
      creator_type: "member",
      creator_id: "member-1",
      parent_issue_id: null,
      position: 1,
      stage: null,
      start_date: null,
      due_date: null,
      metadata: {},
      properties: {},
      created_at: "2026-01-01",
      updated_at: "2026-01-01",
    };
    const completed: Issue = {
      ...blocked,
      id: "done",
      identifier: "TEST-2",
      title: "Finished work",
      status: "done",
      status_category: "done",
    };
    let openIssues = [blocked];
    listIssues.mockImplementation(async (params) => {
      const issues = params?.status_categories ? openIssues : [completed, blocked];
      return { issues, total: issues.length };
    });
    const client = newClient();
    renderList(client);
    await screen.findByText("Acme");
    expect(listIssues).not.toHaveBeenCalled();

    // When the issues tab opens, filtering happens on the server before paging.
    fireEvent.click(screen.getByRole("tab", { name: enChat.doc_file_list.issues }));
    expect(await screen.findByText(blocked.title)).toBeInTheDocument();
    expect(listIssues).toHaveBeenCalledWith(
      expect.objectContaining({ project_id: "proj-1", status_categories: ["unstarted", "started"] }),
    );
    expect(screen.queryByText(completed.title)).not.toBeInTheDocument();

    // Then an authoritative completion event refreshes this project projection.
    openIssues = [];
    act(() => onIssueUpdated(client, "ws-1", { ...blocked, status: "done", status_category: "done" }));
    await waitFor(() => expect(screen.queryByText(blocked.title)).not.toBeInTheDocument(), { timeout: 4_000 });
    expect(screen.getByText(enChat.doc_file_list.no_issues)).toBeInTheDocument();
  });

  it("keeps an unavailable project's directory visible and offers reconnect recovery", async () => {
    session.current.files = {
      ...session.current.files,
      tasks: [],
      directories: [{ project_resource_id: "resource-1", daemon_id: "daemon-1", path: "/offline-project" }],
      repos: [{ url: "https://github.com/other/repository" }],
    };
    renderList(newClient());

    expect(await screen.findByText("/offline-project")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(enChat.doc_file_list.directory_unavailable);
    expect(screen.getByRole("button", { name: enChat.doc_file_list.retry })).toBeEnabled();
    expect(screen.queryByText("other/repository")).not.toBeInTheDocument();
  });

  it("opens a project-bound local directory before any run exists", async () => {
    session.current.files = {
      ...session.current.files,
      tasks: [],
      directories: [
        {
          project_resource_id: "resource-1",
          daemon_id: "daemon-1",
          runtime_id: "rt-1",
          path: "/project",
          label: "Project directory",
        },
      ],
    };
    renderList(newClient());

    fireEvent.click(await screen.findByText("src"));
    fireEvent.click(screen.getByText("app.ts"));

    expect(useDocModeStore.getState().activeBySession["session-1"]).toMatchObject({
      kind: "workspace_file",
      projectResourceId: "resource-1",
      workDir: "/project",
      relativePath: "src/app.ts",
    });
  });

  it("offers both project directories and chat/project worktrees for selection", async () => {
    session.current.files = {
      ...session.current.files,
      directories: [
        { project_resource_id: "resource-1", daemon_id: "daemon-1", runtime_id: "rt-1", path: "/project" },
      ],
      project_tasks: [
        { id: "project-task", runtime_id: "rt-1", work_dir: "/project-worktree", created_at: "2026-01-01" },
      ],
    };
    session.current.entriesByPath = {
      "/project": [{ path: "local.md", size: 5, directory: false }],
      "/project-worktree": [{ path: "worktree.md", size: 5, directory: false }],
    };
    const user = userEvent.setup();
    renderList(newClient());
    await screen.findByText("local.md");
    await user.click(screen.getByRole("button", { name: /Other task directories/ }));
    await user.click(screen.getByRole("combobox", { name: "Directory" }));
    expect(await screen.findByRole("option", { name: /\/work$/ })).toBeInTheDocument();
    await user.click(screen.getByRole("option", { name: /\/project-worktree$/ }));

    expect(await screen.findByText("worktree.md")).toBeInTheDocument();
    expect(screen.queryByText("local.md")).not.toBeInTheDocument();
    expect(Object.values(useLocalDirectoryStore.getState().byScope)[0]?.path).toBe("/project-worktree");
  });

  it("lists workspace files in the files tab and attachments in their own tab", async () => {
    renderList(newClient());
    // The project is the section header and the task-workdir (source) files are
    // the openable rows in the files tab; attachments are not mixed in.
    await screen.findByText("Acme");
    expect(screen.getByText("/work")).toBeInTheDocument();
    expect(screen.getByText("src")).toBeInTheDocument();
    expect(screen.queryByText("report.pdf")).not.toBeInTheDocument();
    fireEvent.click(screen.getByText("src"));
    expect(await screen.findByText("app.ts")).toBeInTheDocument();
    // The attachment is only in the "Attachments" tab, not the files tab.
    fireEvent.click(screen.getByText(enChat.doc_file_list.attachments));
    expect(screen.getByText("report.pdf")).toBeInTheDocument();
  });

  it("separates chat outputs from project reference material", async () => {
    session.current.files.project_attachments = [
      { id: "ref-1", filename: "brief.pdf", url: "", content_type: "application/pdf" } as never,
    ];
    renderList(newClient());
    await screen.findByText("Acme");
    fireEvent.click(screen.getByText(enChat.doc_file_list.attachments));

    expect(screen.getByText("report.pdf")).toBeInTheDocument();
    expect(screen.getByText("brief.pdf")).toBeInTheDocument();
    expect(screen.getAllByText(enChat.doc_file_list.attachment_source_output).length).toBeGreaterThan(0);
    expect(screen.getAllByText(enChat.doc_file_list.attachment_source_reference).length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole("tab", { name: enChat.doc_file_list.attachment_references }));
    expect(screen.getByText("brief.pdf")).toBeInTheDocument();
    expect(screen.queryByText("report.pdf")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: enChat.doc_file_list.attachment_outputs }));
    expect(screen.getByText("report.pdf")).toBeInTheDocument();
    expect(screen.queryByText("brief.pdf")).not.toBeInTheDocument();
  });

  it("shows a retry state when the session file projection fails", async () => {
    session.current.error = new Error("request failed");
    renderList(newClient());

    expect(await screen.findByRole("alert")).toHaveTextContent(enChat.doc_file_list.load_failed);
    session.current.error = null;
    fireEvent.click(screen.getByRole("button", { name: enChat.doc_file_list.retry }));
    expect(await screen.findByText("Acme")).toBeInTheDocument();
  });

  it("searches the full tree and opens matching ancestor folders", async () => {
    renderList(newClient());
    await screen.findByText("Acme");
    expect(screen.queryByText("app.ts")).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(enChat.doc_file_list.filter_placeholder), {
      target: { value: "app.ts" },
    });
    expect(await screen.findByText("app.ts")).toBeInTheDocument();
  });

  it("restores the file search after visiting Source Control", async () => {
    renderList(newClient());
    const filter = await screen.findByRole("textbox", { name: enChat.doc_file_list.filter_placeholder });
    fireEvent.change(filter, { target: { value: "app.ts" } });
    await screen.findByText("app.ts");
    await userEvent.click(screen.getByRole("tab", { name: enChat.doc_file_list.git }));
    expect(filter).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("tab", { name: enChat.doc_file_list.project_files }));
    expect(screen.getByRole("textbox", { name: enChat.doc_file_list.filter_placeholder })).toHaveValue(
      "app.ts",
    );
  });

  it("copies a file's relative path without a runtime file identity", async () => {
    const user = userEvent.setup();
    renderList(newClient());
    await user.click(await screen.findByRole("button", { name: "src" }));
    await user.click(await screen.findByRole("button", { name: "File actions src/app.ts" }));
    await user.click(await screen.findByRole("menuitem", { name: enProjects.resources.copy_path }));
    expect(await navigator.clipboard.readText()).toBe("src/app.ts");
  });

  it("opens the clicked attachment (from the attachments tab) through openDoc", async () => {
    renderList(newClient());
    // Wait for the panel to load, then switch to the attachments tab.
    await screen.findByText("Acme");
    // Attachments live in their own tab, not the files tab.
    fireEvent.click(screen.getByText(enChat.doc_file_list.attachments));
    fireEvent.click(await screen.findByText("report.pdf"));
    const active = useDocModeStore.getState().activeBySession["session-1"];
    expect(active).toMatchObject({ kind: "attachment", id: "att-1" });
  });

  it("opens the clicked workspace file through openDoc", async () => {
    renderList(newClient());
    fireEvent.click(await screen.findByText("src"));
    fireEvent.click(await screen.findByText("app.ts"));
    const active = useDocModeStore.getState().activeBySession["session-1"];
    expect(active).toMatchObject({ kind: "workspace_file", id: expect.stringContaining("src/app.ts") });
  });

  it("searches workspace files without including attachments", async () => {
    renderList(newClient());
    await screen.findByText("Acme");
    // The files tab is source only, so the attachment is excluded from the tree;
    // filtering the source file keeps it and its ancestor folder.
    fireEvent.change(screen.getByLabelText(enChat.doc_file_list.filter_placeholder), {
      target: { value: "app.ts" },
    });
    expect(await screen.findByText("app.ts")).toBeInTheDocument();
    expect(screen.queryByText("report.pdf")).not.toBeInTheDocument();
  });

  it("shows a no-match state when the filter excludes everything", async () => {
    renderList(newClient());
    // Wait for the source (files) tab to load before filtering.
    await screen.findByText("Acme");
    fireEvent.change(screen.getByLabelText(enChat.doc_file_list.filter_placeholder), {
      target: { value: "zzz-nothing" },
    });
    expect(await screen.findByText(enChat.doc_file_list.no_match)).toBeInTheDocument();
  });

  it("lists the project's configured repos when there is no task worktree", async () => {
    // No task worktree entries, but the project configures a repo.
    session.current.entries = [];
    session.current.files = {
      ...session.current.files,
      tasks: [],
      repos: [{ url: "https://github.com/acme/widgets.git", description: "", ref: "main" } as never],
    };
    renderList(newClient());
    // The repo shows as a reference row (not openable), labelled by owner/repo.
    await screen.findByText("Acme");
    expect(screen.getByText("acme/widgets")).toBeInTheDocument();
    // The files tab has no source (worktree) file, so app.ts is gone; the
    // attachment lives in its own tab, not the files tab.
    expect(screen.queryByText("app.ts")).not.toBeInTheDocument();
    expect(screen.queryByText("report.pdf")).not.toBeInTheDocument();
    fireEvent.click(screen.getByText(enChat.doc_file_list.attachments));
    expect(screen.getByText("report.pdf")).toBeInTheDocument();
  });

  it("keeps an unavailable directory selected with retry instead of masking its error with repository links", async () => {
    session.current.workspaceError = new Error("directory has no matching runtime task binding");
    session.current.files = {
      ...session.current.files,
      repos: [{ url: "https://github.com/acme/widgets.git", description: "", ref: "main" } as never],
    };
    renderList(newClient());

    await screen.findByText("Acme");
    expect(await screen.findByRole("alert")).toHaveTextContent(enChat.doc_file_list.load_failed);
    expect(screen.queryByText("acme/widgets")).not.toBeInTheDocument();
    session.current.workspaceError = null;
    fireEvent.click(screen.getByRole("button", { name: enChat.doc_file_list.retry }));
    expect(await screen.findByText("src")).toBeInTheDocument();
  });

  it("keeps the list after a refresh (server data, not recent context)", async () => {
    const queryClient = newClient();
    const first = renderList(queryClient);
    await screen.findByText("Acme");
    // Simulate a refresh: unmount then remount against the same cached query.
    first.unmount();
    renderList(queryClient);
    expect(screen.getByText("Acme")).toBeInTheDocument();
    fireEvent.click(screen.getByText("src"));
    expect(await screen.findByText("app.ts")).toBeInTheDocument();
    // The attachment persists in its own tab across the refresh.
    fireEvent.click(screen.getByText(enChat.doc_file_list.attachments));
    expect(screen.getByText("report.pdf")).toBeInTheDocument();
  });

  it("keeps the file tree and source control on the lead checkout", async () => {
    session.current.files = {
      ...session.current.files,
      tasks: [
        { id: "lead", runtime_id: "rt-1", work_dir: "/lead", created_at: "2026-01-01" } as never,
        { id: "sibling", runtime_id: "rt-1", work_dir: "/sibling", created_at: "2026-01-02" } as never,
      ],
    };
    session.current.entries = [];
    session.current.entriesByPath = {
      "/lead": [{ path: "src/app.ts", size: 10, directory: false }],
      "/sibling": [{ path: "src/app.ts", size: 20, directory: false }],
    };
    renderList(newClient());
    fireEvent.click(await screen.findByText("src"));
    fireEvent.click(await screen.findByText("app.ts"));
    expect(useDocModeStore.getState().activeBySession["session-1"]).toMatchObject({
      kind: "workspace_file",
      workDir: "/lead",
    });
  });

  it("matches the file tree to the task that owns the open document", async () => {
    session.current.files = {
      ...session.current.files,
      tasks: [
        { id: "lead", runtime_id: "rt-1", work_dir: "/lead", created_at: "2026-01-01" } as never,
        { id: "sibling", runtime_id: "rt-1", work_dir: "/sibling", created_at: "2026-01-02" } as never,
      ],
    };
    session.current.entries = [];
    session.current.entriesByPath = {
      "/lead": [{ path: "src/lead.ts", size: 10, directory: false }],
      "/sibling": [{ path: "src/sibling.ts", size: 20, directory: false }],
    };
    useDocModeStore.getState().openDoc("session-1", {
      kind: "workspace_file",
      id: "sibling:src/sibling.ts",
      label: "src/sibling.ts",
      sessionId: "session-1",
      taskId: "sibling",
      runtimeId: "rt-1",
      workDir: "/sibling",
      relativePath: "src/sibling.ts",
    });
    renderList(newClient());

    fireEvent.click(await screen.findByText("src"));
    expect(await screen.findByText("sibling.ts")).toBeInTheDocument();
    expect(screen.queryByText("lead.ts")).not.toBeInTheDocument();
    expect(screen.getByText("/sibling")).toBeInTheDocument();
  });

  it("lets the user switch from an unavailable worktree to another project directory", async () => {
    session.current.files = {
      ...session.current.files,
      tasks: [
        { id: "stale", runtime_id: "rt-old", work_dir: "/stale", created_at: "2026-01-01" } as never,
        { id: "live", runtime_id: "rt-live", work_dir: "/live", created_at: "2026-01-02" } as never,
      ],
    };
    session.current.entries = [];
    session.current.entriesByPath = {
      "/live": [{ path: "src/live.ts", size: 20, directory: false }],
    };
    session.current.workspaceErrorByPath = {
      "/stale": new Error("directory has no matching runtime task binding"),
    };
    renderList(newClient());

    expect(await screen.findByRole("alert")).toHaveTextContent(enChat.doc_file_list.load_failed);
    const user = userEvent.setup();
    await user.click(screen.getByRole("combobox", { name: "Directory" }));
    await user.click(await screen.findByRole("option", { name: /\/live$/ }));
    fireEvent.click(await screen.findByText("src"));
    fireEvent.click(await screen.findByText("live.ts"));
    expect(useDocModeStore.getState().activeBySession["session-1"]).toMatchObject({
      kind: "workspace_file",
      workDir: "/live",
    });
  });

  it("uses a single chat worktree as the initial Source Control scope", async () => {
    session.current.files = {
      ...session.current.files,
      tasks: [{ id: "task-1", runtime_id: "rt-1", work_dir: "/work", created_at: "2026-01-01" } as never],
    };
    renderList(newClient());
    await screen.findByText("Acme");
    await userEvent.click(screen.getByRole("tab", { name: enChat.doc_file_list.git }));
    expect(await screen.findByTestId("git-changes-panel")).toBeInTheDocument();
  });

  it("keeps Source Control as a separate tab when no Git workspace is available", async () => {
    session.current.files = { ...session.current.files, tasks: [] };
    renderList(newClient());
    await screen.findByText("Acme");
    expect(screen.queryByText(enChat.doc_file_list.no_git_checkout)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("tab", { name: enChat.doc_file_list.git }));
    expect(await screen.findByText(enChat.doc_file_list.no_git_checkout)).toBeInTheDocument();
    expect(screen.queryByTestId("git-changes-panel")).not.toBeInTheDocument();
  });

  it("does not read Git from another chat when this project has no directory", async () => {
    session.current.files = {
      ...session.current.files,
      tasks: [],
    };
    useLocalDirectoryStore.setState({
      byScope: {
        [JSON.stringify(["ws-1", null, "other-session", "proj-1"])]: {
          path: "/Users/me/other-project",
          taskId: "task-from-other-chat",
          runtimeId: "runtime-local",
          workspaceId: "ws-1",
        },
      },
    });
    renderList(newClient());
    await screen.findByText("Acme");
    await userEvent.click(screen.getByRole("tab", { name: enChat.doc_file_list.git }));
    expect(await screen.findByText(enChat.doc_file_list.no_git_checkout)).toBeInTheDocument();
    expect(screen.queryByTestId("git-changes-panel")).not.toBeInTheDocument();
  });
});

const sourceRuntimeId = "22222222-2222-4222-8222-222222222222";
const sourceTaskId = "33333333-3333-4333-8333-333333333333";
const fileId = "44444444-4444-4444-8444-444444444444";
const targetRuntimeId = "55555555-5555-4555-8555-555555555555";
const projectResourceId = "66666666-6666-4666-8666-666666666666";
const targetProjectId = "77777777-7777-4777-8777-777777777777";
const handoffSourceResourceId = "efefefef-efef-4fef-8fef-efefefefefef";
const localSenderId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const remoteSenderId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

function signInAsOwner() {
  useAuthStore.setState({
    user: {
      id: "owner",
      name: "Owner",
      email: "owner@example.test",
      profile_description: "",
      avatar_url: null,
      onboarded_at: null,
      onboarding_questionnaire: {},
      language: null,
      timezone: null,
      created_at: "2026-01-01",
      updated_at: "2026-01-01",
    },
  });
}

function prepareHandoffFixture(directory = false, sameHost = directory) {
  const folderCapability = "workspace-folder-handoff-v1";
  signInAsOwner();
  session.current.files.tasks = [
    {
      id: sourceTaskId,
      runtime_id: sourceRuntimeId,
      work_dir: "/work",
      created_at: "2026-01-01",
    },
  ];
  session.current.entries = [{ path: "sample.bin", size: 5, directory, file_id: fileId }];
  handoffApi.listProjects.mockResolvedValue({
    projects: [{ id: targetProjectId, workspace_id: "ws-1", title: "Target project" }],
  });
  const runtimes = [
    {
      id: sourceRuntimeId,
      daemon_id: "host-a",
      status: "online",
      owner_id: "owner",
      name: "Source runtime",
      metadata: {
        capabilities: [
          "workspace-local-handoff-v1",
          "workspace-transfer-download-v1",
          "workspace-verified-move-v1",
          "workspace-verified-folder-move-v1",
          folderCapability,
        ],
      },
    },
    {
      id: targetRuntimeId,
      daemon_id: sameHost ? "host-a" : "host-b",
      status: "online",
      owner_id: "owner",
      name: "Target runtime",
      metadata: {
        capabilities: [
          "workspace-local-handoff-v1",
          "workspace-transfer-receive-v1",
          "workspace-verified-move-v1",
          "workspace-verified-folder-move-v1",
          folderCapability,
        ],
      },
    },
    {
      id: "other-host",
      daemon_id: "host-d",
      status: "online",
      owner_id: "owner",
      name: "Other runtime",
      metadata: { capabilities: ["workspace-transfer-receive-v1"] },
    },
    {
      id: "unavailable",
      daemon_id: "host-c",
      status: "offline",
      owner_id: "owner",
      name: "Offline runtime",
      metadata: { capabilities: ["workspace-transfer-receive-v1"] },
    },
  ];
  handoffApi.listRuntimes.mockResolvedValue(
    runtimes.map((runtime) => ({ ...runtime, workspace_id: "ws-1", runtime_mode: "local" })),
  );
  const resources = [
    {
      id: projectResourceId,
      workspace_id: "ws-1",
      resource_type: "local_directory",
      resource_ref: { daemon_id: sameHost ? "host-a" : "host-b", local_path: "/registered" },
    },
    {
      id: "same-root-resource",
      workspace_id: "ws-1",
      resource_type: "local_directory",
      resource_ref: { daemon_id: "host-a", local_path: "/work/" },
    },
    {
      id: "other-resource",
      workspace_id: "ws-1",
      resource_type: "local_directory",
      resource_ref: { daemon_id: "host-d", local_path: "/other" },
    },
    {
      id: "offline-resource",
      workspace_id: "ws-1",
      resource_type: "local_directory",
      resource_ref: { daemon_id: "host-c", local_path: "/offline" },
    },
  ];
  handoffApi.listProjectResources.mockResolvedValue({
    resources: resources.map((resource) => ({ ...resource, project_id: targetProjectId })),
  });
}

async function openHandoffFromFileActions(
  user: ReturnType<typeof userEvent.setup>,
  action = "Copy to project",
) {
  await user.click(await screen.findByRole("button", { name: "File actions sample.bin" }));
  await user.click(await screen.findByRole("menuitem", { name: action }));
  return screen.findByRole("dialog", { name: action });
}

async function chooseHandoffTarget(user: ReturnType<typeof userEvent.setup>) {
  await user.selectOptions(
    await screen.findByRole("combobox", { name: "Destination project" }),
    await screen.findByRole("option", { name: "Target project" }),
  );
  const folder = await screen.findByRole("combobox", { name: "Runtime folder" });
  await user.selectOptions(
    folder,
    await screen.findByRole("option", { name: "/registered · Target runtime" }),
  );
}

it.each([
  { directory: false, sameHost: false },
  { directory: true, sameHost: true },
  { directory: true, sameHost: false },
])(
  "copies a selected workspace entry and waits for destination confirmation ($directory, $sameHost)",
  async ({ directory, sameHost }) => {
    prepareHandoffFixture(directory, sameHost);
    let posted: WorkspaceHandoffRequest | undefined;
    let statuses = 0;
    handoffApi.startWorkspaceHandoff.mockImplementation(async (_wsId, request) => {
      posted = request;
      return {
        id: request.id,
        state: "receiving",
        ...(sameHost ? {} : { progress: { received_bytes: 1024, total_bytes: 8192 } }),
      };
    });
    handoffApi.getWorkspaceHandoff.mockImplementation(async (wsId, id) => {
      if (
        wsId !== "ws-1" ||
        !posted ||
        posted.id !== id ||
        posted.source.file_id !== fileId ||
        posted.source.task_id !== sourceTaskId ||
        posted.destination.project_resource_id !== projectResourceId ||
        posted.destination.runtime_id !== targetRuntimeId ||
        posted.destination.relative_path !== "inbox/sample.bin"
      ) {
        return { id, state: "failed" };
      }
      if (!sameHost && statuses++ === 0) {
        return { id, state: "receiving", progress: { received_bytes: 8192, total_bytes: 8192 } };
      }
      return { id, state: "copied" };
    });
    renderList(newClient());
    const user = userEvent.setup();
    await screen.findByRole("button", { name: "File actions sample.bin" });
    expect(handoffApi.listProjects).not.toHaveBeenCalled();
    if (directory) {
      await user.click(screen.getByRole("button", { name: "File actions sample.bin" }));
      await user.click(await screen.findByRole("menuitem", { name: "Copy to project" }));
      await screen.findByRole("dialog", { name: "Copy to project" });
    } else {
      await openHandoffFromFileActions(user);
    }
    await chooseHandoffTarget(user);
    expect(screen.queryByRole("option", { name: "/offline · Offline runtime" })).not.toBeInTheDocument();
    const otherHost = screen.queryByRole("option", { name: "/other · Other runtime" });
    if (directory) expect(otherHost).not.toBeInTheDocument();
    else expect(otherHost).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Destination path" })).toHaveValue("sample.bin");
    await user.clear(screen.getByRole("textbox", { name: "Destination path" }));
    await user.type(screen.getByRole("textbox", { name: "Destination path" }), "inbox/sample.bin");
    await user.click(screen.getByRole("button", { name: "Copy" }));

    expect(await screen.findByText(enChat.workspace_handoff.receiving)).toBeInTheDocument();
    const cancel = screen.queryByRole("button", { name: "Cancel copy" });
    if (sameHost) expect(cancel).not.toBeInTheDocument();
    else expect(cancel).toBeInTheDocument();
    if (!sameHost) {
      expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "12");
      expect(await screen.findByText("8 KB / 8 KB")).toBeInTheDocument();
      expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "100");
      expect(screen.queryByText(enChat.workspace_handoff.copied)).not.toBeInTheDocument();
    }
    expect(
      await screen.findByText(enChat.workspace_handoff.copied, {}, { timeout: 4000 }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
    expect(handoffApi.completeWorkspaceHandoffMove).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Copy" })).not.toBeInTheDocument();
    await user.type(screen.getByRole("textbox", { name: "Destination path" }), "2");
    expect(screen.getByRole("button", { name: "Copy" })).toBeEnabled();
  },
);

it.each([false, true])(
  "reopens an unconfirmed handoff and retries with the original route-specific sender (same host: %s)",
  async (sameHost) => {
    prepareHandoffFixture(sameHost, sameHost);
    session.current.files.tasks = [];
    session.current.files.directories = [
      {
        project_resource_id: handoffSourceResourceId,
        daemon_id: "host-a",
        runtime_id: sourceRuntimeId,
        path: "/work",
      },
    ];
    projectFileApi.getWorkspaceFileOperationCapabilities.mockResolvedValue({
      workspace_file_operations_supported: true,
      workspace_file_selection_supported: true,
    });
    projectFileApi.reviewPage.mockImplementation(async () => ({
      path: "/work",
      entries: session.current.entries,
    }));
    const binding = {
      workspace_id: "ws-1",
      runtime_mode: "local",
      status: "online",
      owner_id: "owner",
      daemon_id: "host-a",
    };
    const local = {
      ...binding,
      id: localSenderId,
      name: "Local sender",
      metadata: { capabilities: ["workspace-local-handoff-v1"] },
    };
    const remote = {
      ...binding,
      id: remoteSenderId,
      name: "Remote sender",
      metadata: { capabilities: ["workspace-transfer-download-v1"] },
    };
    const expectedSender = sameHost ? local : remote;
    handoffApi.listRuntimes.mockResolvedValue([
      { ...binding, id: sourceRuntimeId, name: "Browsing runtime", metadata: {} },
      { ...expectedSender, id: "another-account", owner_id: "another-account" },
      { ...expectedSender, id: "another-workspace", workspace_id: "ws-2" },
      { ...expectedSender, id: "another-mode", runtime_mode: "cloud" },
      { ...expectedSender, id: "another-daemon", daemon_id: "host-c" },
      local,
      remote,
      {
        ...binding,
        id: targetRuntimeId,
        name: "Target runtime",
        daemon_id: sameHost ? "host-a" : "host-b",
        metadata: { capabilities: ["workspace-local-handoff-v1", "workspace-transfer-receive-v1"] },
      },
    ]);
    let original: WorkspaceHandoffRequest | undefined;
    handoffApi.startWorkspaceHandoff.mockImplementation(async (_wsId, request) => {
      if (
        request.source.runtime_id !== expectedSender.id ||
        request.source.project_resource_id !== handoffSourceResourceId ||
        request.source.path !== "/work" ||
        request.source.file_id !== fileId ||
        request.source.task_id !== undefined
      ) {
        return { id: request.id, state: "failed" };
      }
      if (!original) {
        original = request;
        throw new TypeError("Lost the start response");
      }
      return {
        id: request.id,
        state:
          request.id === original.id && request.source.runtime_id === original.source.runtime_id
            ? "copied"
            : "failed",
      };
    });
    handoffApi.getWorkspaceHandoff.mockRejectedValue(new TypeError("Offline"));
    renderList(newClient());
    const user = userEvent.setup();
    await openHandoffFromFileActions(user);
    await chooseHandoffTarget(user);
    await user.click(screen.getByRole("button", { name: "Copy" }));
    await screen.findByText(enChat.workspace_handoff.unknown);
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Copy to project" })).not.toBeInTheDocument(),
    );
    expect(handoffApi.cancelWorkspaceHandoff).not.toHaveBeenCalled();

    await openHandoffFromFileActions(user);
    await user.click(screen.getByRole("button", { name: enChat.workspace_handoff.retry }));
    expect(await screen.findByText(enChat.workspace_handoff.copied)).toBeInTheDocument();
    expect(handoffApi.startWorkspaceHandoff).toHaveBeenCalledTimes(2);
  },
);

it("shows cancellation only after the receiving runtime confirms it", async () => {
  prepareHandoffFixture();
  handoffApi.startWorkspaceHandoff.mockImplementation(async (_wsId, request) => ({
    id: request.id,
    state: "receiving",
  }));
  handoffApi.getWorkspaceHandoff.mockImplementation(async (_wsId, id) => ({ id, state: "receiving" }));
  let confirmCancellation: (() => void) | undefined;
  handoffApi.cancelWorkspaceHandoff.mockImplementation(
    (wsId, id) =>
      new Promise((resolve) => {
        confirmCancellation = () => resolve({ id, state: wsId === "ws-1" ? "canceled" : "unknown" });
      }),
  );
  renderList(newClient());
  const user = userEvent.setup();
  await openHandoffFromFileActions(user);
  await chooseHandoffTarget(user);
  await user.click(screen.getByRole("button", { name: "Copy" }));
  await user.click(await screen.findByRole("button", { name: "Cancel copy" }));
  await waitFor(() => expect(confirmCancellation).toBeTypeOf("function"));

  expect(screen.queryByText(enChat.workspace_handoff.canceled)).not.toBeInTheDocument();
  confirmCancellation?.();
  expect(await screen.findByText(enChat.workspace_handoff.canceled)).toBeInTheDocument();
});

const registeredRoot = "/registered";
const registeredRuntime = "88888888-8888-4888-8888-888888888888";
const registeredDirectoryId = "a".repeat(64);
const createdFileId = "99999999-9999-4999-8999-999999999999";
const admittedOperationId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

function selectProjectDirectories() {
  session.current.files = {
    ...session.current.files,
    tasks: [],
    directories: [
      {
        project_resource_id: projectResourceId,
        daemon_id: "registered-host",
        runtime_id: registeredRuntime,
        path: registeredRoot,
      },
    ],
  };
  projectFileApi.getWorkspaceFileOperationCapabilities.mockResolvedValue({
    workspace_file_operations_supported: true,
    workspace_file_selection_supported: true,
  });
}

it.each(["registered", "task"] as const)(
  "preserves the %s directory cache scope when switching chats",
  async (kind) => {
    if (kind === "registered") selectProjectDirectories();
    const user = {
      id: "owner",
      name: "Owner",
      email: "owner@example.test",
      profile_description: "",
      avatar_url: null,
      onboarded_at: null,
      onboarding_questionnaire: {},
      language: null,
      timezone: null,
      created_at: "2026-01-01",
      updated_at: "2026-01-01",
    };
    useAuthStore.setState({ status: "authenticated", user });
    session.current.shallow = true;
    session.current.entriesByRelativePath["."] = [{ path: "shared.txt", size: 8, directory: false }];
    const client = newClient();
    const view = renderList(client);
    expect(await screen.findByText("shared.txt")).toBeInTheDocument();
    expect(session.current.directoryRequests).toEqual(["."]);

    view.rerender(fileList(client, "ws-1", "linked-chat-2"));
    expect(await screen.findByText("shared.txt")).toBeInTheDocument();
    const reads = kind === "registered" ? 1 : 2;
    expect(session.current.directoryRequests).toHaveLength(reads);

    session.current.entriesByRelativePath["."] = [{ path: "other-account.txt", size: 12, directory: false }];
    act(() => useAuthStore.setState({ user: { ...user, id: "another-account" } }));
    expect(await screen.findByText("other-account.txt")).toBeInTheDocument();
    expect(screen.queryByText("shared.txt")).not.toBeInTheDocument();
    expect(session.current.directoryRequests).toHaveLength(reads + 1);
  },
);

async function clickProjectFileAction(
  user: ReturnType<typeof userEvent.setup>,
  filename: string,
  action: string,
) {
  await user.click(await screen.findByRole("button", { name: `File actions ${filename}` }));
  await user.click(await screen.findByRole("menuitem", { name: action }));
}

it("creates, renames, trashes and restores in the registered folder through confirmed receipts", async () => {
  selectProjectDirectories();
  let existing: string | undefined;
  let folder: string | undefined;
  let deleted: { readonly path: string; readonly recovery_id: string } | undefined;
  let revision = 0;
  const trashOffsets: number[] = [];
  const restoredIds: string[] = [];
  const firstRefresh = Promise.withResolvers<void>();
  let trashCount = 0;
  projectFileApi.reviewPage.mockImplementation((input) => {
    if (
      input.project_resource_id !== projectResourceId ||
      input.runtime_id !== registeredRuntime ||
      input.path !== registeredRoot ||
      input.task_id
    )
      return Promise.reject(new Error("Expected registered directory scope"));
    const request = pagedReviewRequestSchema.parse(input);
    if (request.action === "workspace_files")
      return Promise.resolve(
        parsePagedReviewResponse(request, {
          path: registeredRoot,
          directory_id: registeredDirectoryId,
          entries: [
            ...(folder ? [{ path: folder, directory: true, size: 0, file_id: fileId }] : []),
            ...(existing ? [{ path: existing, directory: false, size: 0, file_id: createdFileId }] : []),
          ],
          file_operations_supported: true,
          file_operation_identity_supported: true,
          file_edit_identity_supported: false,
        }),
      );
    if (request.action === "workspace_trash") {
      const offset = request.offset ?? 0;
      trashOffsets.push(offset);
      const result = parsePagedReviewResponse(request, {
        kind: "workspace_trash",
        path: registeredRoot,
        items:
          offset === 0
            ? deleted
              ? [{ ...deleted, directory: false }]
              : []
            : [{ path: "older.md", recovery_id: "older-recovery", directory: false }],
        next_offset: offset === 0 && !deleted ? 0 : offset + 1,
        has_more: offset === 0 && !!deleted,
      });
      return trashCount === 2 ? firstRefresh.promise.then(() => result) : Promise.resolve(result);
    }
    const operation = request.file_operation;
    if (request.action !== "file_operation" || !operation || !request.command_id)
      return Promise.reject(new Error("Expected a tracked file operation"));
    let destination: string | undefined;
    let recovery: string | undefined;
    switch (operation.kind) {
      case "create_file":
        existing = operation.path;
        break;
      case "move":
        if (existing !== operation.path || operation.expected_file_id !== createdFileId)
          return Promise.reject(new Error("Unexpected move source"));
        destination = operation.destination;
        existing = destination;
        break;
      case "trash":
        if (existing !== operation.path || operation.expected_file_id !== createdFileId)
          return Promise.reject(new Error("Unexpected trash source"));
        trashCount++;
        recovery = request.command_id;
        deleted = { path: operation.path, recovery_id: recovery };
        existing = undefined;
        break;
      case "restore":
        if (operation.recovery_id !== deleted?.recovery_id)
          return Promise.reject(new Error("Unexpected trash identity"));
        restoredIds.push(operation.recovery_id);
        recovery = operation.recovery_id;
        existing = operation.path;
        deleted = undefined;
        break;
      case "create_directory":
        folder = operation.path;
        break;
    }
    return Promise.resolve(
      parsePagedReviewResponse(request, {
        kind: "file_operation",
        command_id: request.command_id,
        operation_id: admittedOperationId,
        file_id: operation.kind === "create_directory" ? fileId : createdFileId,
        directory_id: registeredDirectoryId,
        directory_revision: ++revision,
        operation: operation.kind,
        path: operation.path,
        directory: operation.kind === "create_directory",
        destination,
        recovery_id: recovery,
      }),
    );
  });

  renderList(newClient());
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: enChat.file_creation.new }));
  await user.selectOptions(
    screen.getByRole("combobox", { name: enChat.file_creation.type }),
    "create_directory",
  );
  await user.type(screen.getByRole("textbox", { name: enChat.file_creation.path }), "notes");
  await user.click(screen.getByRole("button", { name: enChat.file_creation.create }));
  expect(await screen.findByRole("button", { name: "notes" })).toBeInTheDocument();

  await user.click(await screen.findByRole("button", { name: enChat.file_creation.new }));
  await user.selectOptions(screen.getByRole("combobox", { name: enChat.file_creation.type }), "create_file");
  await user.type(screen.getByRole("textbox", { name: enChat.file_creation.path }), "draft.md");
  await user.click(screen.getByRole("button", { name: enChat.file_creation.create }));
  expect(await screen.findByRole("button", { name: "File actions draft.md" })).toBeInTheDocument();
  expect(useDocModeStore.getState().activeBySession["session-1"]).toMatchObject({
    projectResourceId,
    runtimeId: registeredRuntime,
    workDir: registeredRoot,
    relativePath: "draft.md",
    fileId: createdFileId,
  });

  await clickProjectFileAction(user, "draft.md", enChat.file_operations.move);
  const rename = screen.getByRole("textbox", { name: enChat.file_operations.destination });
  await user.clear(rename);
  await user.type(rename, "notes/renamed.md");
  await user.click(screen.getByRole("button", { name: enChat.file_operations.move }));
  await user.click(await screen.findByRole("button", { name: "notes" }));
  expect(await screen.findByRole("button", { name: "File actions notes/renamed.md" })).toBeInTheDocument();
  expect(useDocModeStore.getState().activeBySession["session-1"]).toMatchObject({
    relativePath: "notes/renamed.md",
    fileId: createdFileId,
  });

  await clickProjectFileAction(user, "notes/renamed.md", enChat.file_operations.trash);
  await user.click(screen.getByRole("button", { name: enChat.file_operations.trash }));
  await waitFor(() => expect(useDocModeStore.getState().activeBySession["session-1"]).toBeNull());
  await user.click(await screen.findByRole("button", { name: enChat.file_operations.recycle_bin }));
  await user.click(await screen.findByRole("button", { name: enChat.doc_file_list.load_more }));
  await waitFor(() => expect(trashOffsets).toEqual([0, 1]));
  expect(await screen.findByText("older.md")).toBeInTheDocument();
  await user.click(screen.getAllByRole("button", { name: enChat.file_operations.restore })[0]!);
  const restore = await screen.findByRole("textbox", { name: enChat.file_operations.destination });
  await user.clear(restore);
  await user.type(restore, "restored.md");
  await user.click(await screen.findByRole("button", { name: enChat.file_operations.restore }));

  expect(await screen.findByRole("button", { name: "File actions restored.md" })).toBeInTheDocument();
  expect(useWorkspaceFileOperationStore.getState().pending).toEqual({});
  await clickProjectFileAction(user, "restored.md", enChat.file_operations.trash);
  await user.click(screen.getByRole("button", { name: enChat.file_operations.trash }));
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: "File actions restored.md" })).not.toBeInTheDocument(),
  );
  await user.click(screen.getByRole("button", { name: enChat.file_operations.recycle_bin }));
  try {
    await waitFor(() => expect(trashOffsets).toEqual([0, 1, 0]));
    expect(screen.getByRole("button", { name: enChat.file_operations.restore })).toBeDisabled();
  } finally {
    firstRefresh.resolve();
  }
  await waitFor(() =>
    expect(screen.getByRole("button", { name: enChat.file_operations.restore })).toBeEnabled(),
  );
  expect(trashOffsets).toEqual([0, 1, 0]);
  await user.click(await screen.findByRole("button", { name: enChat.doc_file_list.load_more }));
  await waitFor(() => expect(trashOffsets).toEqual([0, 1, 0, 1]));
  expect(await screen.findByText("older.md")).toBeInTheDocument();
  await user.click(screen.getAllByRole("button", { name: enChat.file_operations.restore })[0]!);
  expect(await screen.findByRole("textbox", { name: enChat.file_operations.destination })).toHaveValue(
    "restored.md",
  );
  await user.click(screen.getByRole("button", { name: enChat.file_operations.restore }));
  expect(await screen.findByRole("button", { name: "File actions restored.md" })).toBeInTheDocument();
  expect(restoredIds).toHaveLength(2);
  expect(new Set(restoredIds).size).toBe(2);
  expect(trashOffsets).toEqual([0, 1, 0, 1]);
});

it("keeps a switched legacy project directory read-only and does not rebind an open file to the same path there", async () => {
  selectProjectDirectories();
  handoffApi.listProjects.mockResolvedValue({ projects: [] });
  const legacyId = "abababab-abab-4bab-8bab-abababababab";
  session.current.files.directories = [
    ...(session.current.files.directories ?? []),
    {
      project_resource_id: legacyId,
      daemon_id: "legacy-host",
      runtime_id: targetRuntimeId,
      path: "/legacy",
      label: "Legacy directory",
    },
  ];
  projectFileApi.reviewPage.mockImplementation((input) => {
    if (input.action !== "workspace_files") return undefined;
    const writable = input.project_resource_id === projectResourceId;
    return Promise.resolve({
      path: input.path,
      entries: [{ path: "same.md", size: 1, directory: false, file_id: writable ? createdFileId : fileId }],
      file_operations_supported: writable,
      file_operation_identity_supported: writable,
    });
  });
  renderList(newClient());
  const user = userEvent.setup();
  expect(await screen.findByRole("button", { name: enChat.file_creation.new })).toBeEnabled();
  await user.click(screen.getByRole("button", { name: "same.md" }));
  await user.click(screen.getByRole("combobox", { name: enChat.doc_file_list.directory }));
  await user.click(await screen.findByRole("option", { name: /Legacy directory/ }));

  expect(await screen.findByText(enChat.doc_file_list.read_only)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: enChat.file_creation.new })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: enChat.file_operations.recycle_bin })).not.toBeInTheDocument();
  await user.click(await screen.findByRole("button", { name: "File actions same.md" }));
  expect(
    screen.queryByRole("menuitem", { name: enChat.workspace_handoff.move_title }),
  ).not.toBeInTheDocument();
  await user.click(await screen.findByRole("menuitem", { name: enChat.workspace_handoff.title }));
  expect(await screen.findByRole("dialog", { name: enChat.workspace_handoff.title })).toBeInTheDocument();
  expect(useDocModeStore.getState().activeBySession["session-1"]).toMatchObject({
    projectResourceId,
    runtimeId: registeredRuntime,
    workDir: registeredRoot,
    fileId: createdFileId,
  });
});

class DirectoryChannel extends EventTarget {
  readyState: RTCDataChannelState = "connecting";
  readonly send = vi.fn<(message: string) => void>();
  close() {
    this.readyState = "closed";
  }
  deliver(id: number, result: unknown) {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ id, result }) }));
  }
}

class DirectoryPeer extends EventTarget {
  static active: DirectoryPeer[] = [];
  static holdChannelOpen = false;
  readonly channel = new DirectoryChannel();
  readonly iceGatheringState = "complete";
  localDescription?: RTCSessionDescriptionInit;
  constructor() {
    super();
    DirectoryPeer.active.push(this);
  }
  createDataChannel() {
    return this.channel;
  }
  async createOffer(): Promise<RTCSessionDescriptionInit> {
    return { type: "offer", sdp: "browser offer" };
  }
  async setLocalDescription(offer: RTCSessionDescriptionInit) {
    this.localDescription = offer;
  }
  async setRemoteDescription() {
    if (!DirectoryPeer.holdChannelOpen) this.openChannel();
  }
  openChannel() {
    this.channel.readyState = "open";
    this.channel.dispatchEvent(new Event("open"));
  }
  close() {
    this.channel.close();
  }
}

const rootDirectory = {
  path: "/work",
  recursive: false,
  truncated: false,
  next_offset: 1,
  has_more: false,
  directory_id: registeredDirectoryId,
  directory_revision: 4,
  file_operations_supported: true,
  file_operation_identity_supported: true,
  entries: [{ path: "src", size: 0, directory: true, file_id: fileId }],
};
const directEntry = { path: "src/report.txt", directory: false, size: 6 };
const resolvedEntry = {
  ...directEntry,
  file_id: createdFileId,
  directory_id: registeredDirectoryId,
  directory_revision: 4,
};
const warmDirectoryPage = { path: "src", entries: [directEntry], next_offset: 1, has_more: false };

function prepareDirectDirectory({
  supportsItem = true,
  supportsSearch = false,
  cancelReads = false,
  directoryPositions = false,
  directoryAuthority = false,
  resolveItem = () => Promise.resolve(Response.json(resolvedEntry)),
  readRuntimes,
}: {
  readonly supportsItem?: boolean;
  readonly supportsSearch?: boolean;
  readonly cancelReads?: boolean;
  readonly directoryPositions?: boolean;
  readonly directoryAuthority?: boolean;
  readonly resolveItem?: (init: RequestInit) => Promise<Response>;
  readonly readRuntimes?: (runtime: RuntimeDevice) => Promise<RuntimeDevice[]>;
} = {}) {
  prepareHandoffFixture();
  useAuthStore.setState({ status: "authenticated" });
  projectFileApi.getWorkspaceFileOperationCapabilities.mockResolvedValue({
    workspace_file_operations_supported: true,
    workspace_file_selection_supported: true,
  });
  const client = newClient();
  const runtime: RuntimeDevice = {
    id: sourceRuntimeId,
    daemon_id: "host-a",
    status: "online",
    owner_id: "owner",
    name: "Source runtime",
    workspace_id: "ws-1",
    runtime_mode: "local",
    provider: "codex",
    launch_header: "",
    device_info: "host-a",
    visibility: "private",
    last_seen_at: null,
    created_at: "2026-01-01",
    updated_at: "2026-01-01",
    metadata: {
      capabilities: [
        "workspace-review-peer-v1",
        ...(supportsItem ? ["workspace-item-v1"] : []),
        ...(supportsSearch ? ["workspace-review-search-v1"] : []),
      ],
    },
  };
  if (readRuntimes) handoffApi.listRuntimes.mockImplementation(() => readRuntimes(runtime));
  else client.setQueryData(runtimeListOptions("ws-1").queryKey, [runtime]);
  projectFileApi.reviewPage.mockImplementation(async (request) => {
    if (request.action === "file_operation")
      return {
        kind: "file_operation",
        command_id: request.command_id,
        operation: "trash",
        operation_id: admittedOperationId,
        file_id:
          request.file_operation?.kind === "trash" ? request.file_operation.expected_file_id : undefined,
        directory_id: registeredDirectoryId,
        directory_revision: 5,
        directory: false,
        path: "src/report.txt",
        recovery_id: "recovery-id",
      };
    if (request.relative_path === ".") return rootDirectory;
    return {
      ...rootDirectory,
      entries: [{ path: "src/server.txt", directory: false, size: 3, file_id: createdFileId }],
      next_offset: (request.offset ?? 0) + 1,
    };
  });
  const browserHttp = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async (url, init) => {
    if (url.endsWith("/mirror/config")) return Response.json({ ice_servers: [] });
    if (url.endsWith("/workspace-item")) return resolveItem(init);
    return Response.json({
      sdp: { type: "answer", sdp: "runtime answer" },
      expires_at: new Date(Date.now() + 60_000).toISOString(),
      session_id: "973dcf54-cde2-4a1b-808c-ebd6220bac85",
      ...(cancelReads ? { cancel_reads: true } : {}),
      ...(directoryPositions ? { directory_positions: true } : {}),
      ...(directoryAuthority
        ? { directory_authority: { directory_id: registeredDirectoryId, file_operations_supported: true } }
        : {}),
    });
  });
  vi.stubGlobal("fetch", browserHttp);
  vi.stubGlobal("RTCPeerConnection", DirectoryPeer);
  const transport = new ApiClient("https://api.test");
  transport.setToken("test-credential");
  setApiInstance(transport);
  return { client, browserHttp };
}

async function openedDirectoryChannel() {
  return waitFor(() => {
    const channel = DirectoryPeer.active[0]?.channel;
    if (channel?.readyState !== "open") throw new Error("Directory peer is not open");
    return channel;
  });
}

describe("warm chat directories", () => {
  afterEach(() => {
    setApiInstance(new ApiClient("https://api.test"));
    DirectoryPeer.active = [];
    DirectoryPeer.holdChannelOpen = false;
    vi.unstubAllGlobals();
  });

  it("waits for the cold runtime catalog before reading the first directory", async () => {
    const release = Promise.withResolvers<void>();
    const readRuntimes = vi.fn(async (runtime: RuntimeDevice) => {
      await release.promise;
      return [runtime];
    });
    const { client } = prepareDirectDirectory({ directoryAuthority: true, readRuntimes });
    renderList(client);
    expect(projectFileApi.reviewPage).not.toHaveBeenCalled();
    await waitFor(() => expect(readRuntimes).toHaveBeenCalledOnce());
    expect(projectFileApi.reviewPage).not.toHaveBeenCalled();

    await act(async () => release.resolve());
    const channel = await openedDirectoryChannel();
    await waitFor(() => expect(channel.send).toHaveBeenCalledOnce());
    act(() =>
      channel.deliver(1, {
        path: "",
        entries: [{ path: "first.txt", size: 5, directory: false }],
        next_offset: 1,
        has_more: false,
        listing_revision: "e".repeat(64),
      }),
    );
    expect(await screen.findByRole("button", { name: "first.txt" })).toBeInTheDocument();
    expect(projectFileApi.reviewPage).not.toHaveBeenCalled();
  });

  it("renders the first page from an authorized channel without an API listing", async () => {
    const { client } = prepareDirectDirectory({ directoryAuthority: true });
    renderList(client);
    const channel = await openedDirectoryChannel();
    await waitFor(() => expect(channel.send).toHaveBeenCalledOnce());
    expect(JSON.parse(channel.send.mock.lastCall?.[0] ?? "{}")).toMatchObject({
      op: "directories.list",
      path: "",
    });
    act(() =>
      channel.deliver(1, {
        path: "",
        entries: [{ path: "first.txt", size: 5, directory: false }],
        next_offset: 1,
        has_more: false,
        listing_revision: "e".repeat(64),
      }),
    );
    expect(await screen.findByRole("button", { name: "first.txt" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "File actions first.txt" })).toBeInTheDocument();
    expect(projectFileApi.reviewPage).not.toHaveBeenCalled();
  });

  it.each([
    { directoryPositions: true, delayed: false },
    { directoryPositions: true, delayed: true },
    { directoryPositions: false, delayed: false },
  ])(
    "continues an API root with positions=$directoryPositions and delayed opening=$delayed",
    async ({ directoryPositions, delayed }) => {
      const { client } = prepareDirectDirectory({ directoryPositions });
      DirectoryPeer.holdChannelOpen = delayed;
      const revision = "d".repeat(64);
      projectFileApi.reviewPage.mockResolvedValueOnce({
        ...rootDirectory,
        has_more: true,
        listing_revision: revision,
      });
      if (!directoryPositions) {
        projectFileApi.reviewPage.mockResolvedValueOnce({
          ...rootDirectory,
          next_offset: 2,
          listing_revision: revision,
          entries: [{ ...directEntry, path: "next.txt" }],
        });
      }
      renderList(client);
      await screen.findByRole("button", { name: "src" });
      if (!delayed) await openedDirectoryChannel();
      await userEvent.setup().click(screen.getByRole("button", { name: enChat.doc_file_list.load_more }));
      const peer = DirectoryPeer.active[0];
      if (!peer) throw new Error("Missing directory peer");
      const { channel } = peer;
      if (delayed) {
        expect(channel.send).not.toHaveBeenCalled();
        expect(projectFileApi.reviewPage).toHaveBeenCalledOnce();
        act(() => peer.openChannel());
      }

      if (directoryPositions) {
        await waitFor(() => expect(channel.send).toHaveBeenCalledOnce());
        expect(JSON.parse(channel.send.mock.lastCall?.[0] ?? "{}")).toMatchObject({
          op: "directories.list",
          path: "",
          directory_offset: 1,
          listing_revision: revision,
        });
        act(() =>
          channel.deliver(1, {
            path: "",
            entries: [{ ...directEntry, path: "next.txt" }],
            next_offset: 2,
            has_more: false,
            listing_revision: revision,
          }),
        );
      }
      expect(await screen.findByRole("button", { name: "next.txt" })).toBeInTheDocument();
      expect(channel.send).toHaveBeenCalledTimes(directoryPositions ? 1 : 0);
      expect(
        projectFileApi.reviewPage.mock.calls.map(([request]) => [request.offset, request.snapshot_id]),
      ).toEqual(
        directoryPositions
          ? [[0, undefined]]
          : [
              [0, undefined],
              [1, revision],
            ],
      );
    },
  );

  it("revalidates a warm root and loads its continuation on the scoped peer", async () => {
    const { client } = prepareDirectDirectory();
    const revision = "e".repeat(64);
    const panel = renderList(client);
    await screen.findByRole("button", { name: "src" });
    const channel = await openedDirectoryChannel();

    panel.unmount();
    client.setQueriesData({ queryKey: ["chat-workspace-files", "ws-1"] }, (data) => data, {
      updatedAt: Date.now() - 61_000,
    });
    renderList(client);
    await waitFor(() => expect(channel.send).toHaveBeenCalledOnce());
    expect(JSON.parse(channel.send.mock.lastCall?.[0] ?? "{}")).toMatchObject({
      op: "directories.list",
      path: "",
    });
    act(() =>
      channel.deliver(1, {
        path: "",
        entries: [{ ...directEntry, path: "root.txt" }],
        next_offset: 1,
        has_more: true,
        next_cursor: "root_next",
        listing_revision: revision,
      }),
    );
    expect(await screen.findByRole("button", { name: "root.txt" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "File actions root.txt" })).toBeInTheDocument();

    await userEvent.setup().click(screen.getByRole("button", { name: enChat.doc_file_list.load_more }));
    await waitFor(() => expect(channel.send).toHaveBeenCalledTimes(2));
    expect(JSON.parse(channel.send.mock.lastCall?.[0] ?? "{}")).toMatchObject({
      op: "directories.list",
      path: "",
      cursor: "root_next",
    });
    act(() =>
      channel.deliver(2, {
        path: "",
        entries: [{ ...directEntry, path: "next.txt" }],
        next_offset: 2,
        has_more: false,
        listing_revision: revision,
      }),
    );
    expect(await screen.findByRole("button", { name: "next.txt" })).toBeInTheDocument();
    expect(
      projectFileApi.reviewPage.mock.calls.map(([request]) => [request.action, request.relative_path]),
    ).toEqual([["workspace_files", "."]]);

    await act(async () => {
      await refreshWorkspaceFileListings(client, { queryKey: ["chat-workspace-files", "ws-1"] });
    });
    expect(await screen.findByRole("button", { name: "src" })).toBeInTheDocument();
    expect(channel.send).toHaveBeenCalledTimes(2);
    expect(
      projectFileApi.reviewPage.mock.calls.map(([request]) => [request.action, request.relative_path]),
    ).toEqual([
      ["workspace_files", "."],
      ["workspace_files", "."],
    ]);
  });

  it.each(["collapse and reopen", "refresh"] as const)(
    "cancels a directory read and reuses its peer on %s",
    async (action) => {
      const { client } = prepareDirectDirectory({ cancelReads: true });
      renderList(client);
      const user = userEvent.setup();
      const folder = await screen.findByRole("button", { name: "src" });
      const channel = await openedDirectoryChannel();
      await user.click(folder);
      await waitFor(() => expect(channel.send).toHaveBeenCalledTimes(1));
      let refreshed: Promise<void> | undefined;
      if (action === "collapse and reopen") await user.click(folder);
      else
        act(() => {
          refreshed = refreshWorkspaceFileListings(client, {
            queryKey: ["chat-workspace-files", "ws-1"],
            predicate: ({ queryKey }) => queryKey[7] === "src",
          });
        });
      await waitFor(() =>
        expect(channel.send).toHaveBeenLastCalledWith(JSON.stringify({ id: 1, op: "cancel" })),
      );
      act(() =>
        channel.dispatchEvent(
          new MessageEvent("message", { data: JSON.stringify({ id: 1, error: "failed" }) }),
        ),
      );

      if (action === "collapse and reopen") await user.click(folder);
      await waitFor(() => expect(channel.send).toHaveBeenCalledTimes(3));
      expect(JSON.parse(channel.send.mock.lastCall?.[0] ?? "{}")).toMatchObject({
        id: 2,
        op: "directories.list",
        path: "src",
      });
      await act(async () => {
        channel.deliver(2, warmDirectoryPage);
        await refreshed;
      });
      expect(await screen.findByRole("button", { name: "report.txt" })).toBeInTheDocument();
      expect(DirectoryPeer.active).toHaveLength(1);
      expect(projectFileApi.reviewPage.mock.calls.map(([request]) => request.relative_path)).toEqual(["."]);
    },
  );

  it("opens the scoped peer while the authoritative root is still loading", async () => {
    const { client } = prepareDirectDirectory();
    const firstPage = Promise.withResolvers<typeof rootDirectory>();
    projectFileApi.reviewPage.mockReturnValueOnce(firstPage.promise);
    renderList(client);

    const channel = await openedDirectoryChannel();
    expect(screen.queryByRole("button", { name: "src" })).not.toBeInTheDocument();
    expect(channel.send).not.toHaveBeenCalled();

    await act(async () => firstPage.resolve(rootDirectory));
    await userEvent.setup().click(await screen.findByRole("button", { name: "src" }));
    await waitFor(() => expect(channel.send).toHaveBeenCalledOnce());
    act(() => channel.deliver(1, warmDirectoryPage));
    expect(await screen.findByRole("button", { name: "report.txt" })).toBeInTheDocument();
    expect(
      projectFileApi.reviewPage.mock.calls.map(([request]) => [request.action, request.relative_path]),
    ).toEqual([["workspace_files", "."]]);
  });

  it("loads only the root over HTTPS and performs one child metadata read before explicit trash resolution", async () => {
    const { client, browserHttp } = prepareDirectDirectory();
    renderList(client);
    const user = userEvent.setup();
    const root = await screen.findByRole("button", { name: "src" });
    const channel = await openedDirectoryChannel();
    await user.click(root);
    await waitFor(() => expect(channel.send).toHaveBeenCalledOnce());
    act(() => channel.deliver(1, warmDirectoryPage));
    const actions = await screen.findByRole("button", { name: "File actions src/report.txt" });
    expect(
      projectFileApi.reviewPage.mock.calls.map(([request]) => [request.action, request.relative_path]),
    ).toEqual([["workspace_files", "."]]);
    expect(browserHttp.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
      `/api/runtimes/${sourceRuntimeId}/mirror/config`,
      "/api/local-reviews/workspace-peer",
    ]);
    expect(JSON.parse(channel.send.mock.lastCall?.[0] ?? "{}")).toEqual({
      id: 1,
      op: "directories.list",
      path: "src",
      limit: 100,
    });
    await user.click(actions);
    expect(browserHttp.mock.calls.filter(([url]) => url.endsWith("/workspace-item"))).toEqual([]);
    await user.click(await screen.findByRole("menuitem", { name: "Move to trash" }));
    const confirmation = await screen.findByRole("alertdialog", { name: "Move to trash" });
    expect(confirmation).toHaveTextContent("src/report.txt");
    const targeted = browserHttp.mock.calls.filter(([url]) => url.endsWith("/workspace-item"));
    expect(targeted).toHaveLength(1);
    expect(JSON.parse(String(targeted[0]?.[1].body))).toEqual({
      runtime_id: sourceRuntimeId,
      task_id: sourceTaskId,
      path: "/work",
      relative_path: "src/report.txt",
    });
    await user.click(screen.getByRole("button", { name: "Move to trash" }));
    await waitFor(() =>
      expect(screen.queryByRole("alertdialog", { name: "Move to trash" })).not.toBeInTheDocument(),
    );
    expect(
      projectFileApi.reviewPage.mock.calls.find(([request]) => request.action === "file_operation")?.[0]
        .file_operation,
    ).toEqual({
      kind: "trash",
      path: "src/report.txt",
      expected_file_id: createdFileId,
    });
  });

  it("passes the warm continuation cursor and falls back to the matching offset when the response is invalid", async () => {
    const { client } = prepareDirectDirectory();
    renderList(client);
    const user = userEvent.setup();
    const root = await screen.findByRole("button", { name: "src" });
    const channel = await openedDirectoryChannel();
    await user.click(root);
    await waitFor(() => expect(channel.send).toHaveBeenCalledTimes(1));
    act(() =>
      channel.deliver(1, {
        ...warmDirectoryPage,
        next_offset: 3,
        has_more: true,
        next_cursor: "directory_page_2",
      }),
    );
    await user.click(await screen.findByRole("button", { name: enChat.doc_file_list.load_more }));
    await waitFor(() => expect(channel.send).toHaveBeenCalledTimes(2));
    expect(JSON.parse(channel.send.mock.lastCall?.[0] ?? "{}")).toEqual({
      id: 2,
      op: "directories.list",
      path: "src",
      limit: 100,
      cursor: "directory_page_2",
    });
    act(() => channel.deliver(2, { ...warmDirectoryPage, path: "outside", next_offset: 4 }));
    expect(await screen.findByRole("button", { name: "server.txt" })).toBeInTheDocument();
    expect(
      projectFileApi.reviewPage.mock.calls.map(([request]) => [request.relative_path, request.offset]),
    ).toEqual([
      [".", 0],
      ["src", 3],
    ]);
  });

  it("restarts a child listing after a stale continuation without appending a different revision", async () => {
    const { client } = prepareDirectDirectory();
    const oldRevision = "a".repeat(64);
    const newRevision = "b".repeat(64);
    renderList(client);
    const user = userEvent.setup();
    const folder = await screen.findByRole("button", { name: "src" });
    const channel = await openedDirectoryChannel();
    await user.click(folder);
    await waitFor(() => expect(channel.send).toHaveBeenCalledTimes(1));
    act(() =>
      channel.deliver(1, {
        ...warmDirectoryPage,
        listing_revision: oldRevision,
        next_offset: 1,
        has_more: true,
        next_cursor: "old",
      }),
    );
    expect(await screen.findByRole("button", { name: "report.txt" })).toBeInTheDocument();
    await user.click(await screen.findByRole("button", { name: enChat.doc_file_list.load_more }));
    await waitFor(() => expect(channel.send).toHaveBeenCalledTimes(2));
    projectFileApi.reviewPage.mockRejectedValueOnce(new Error("directory changed"));
    act(() =>
      channel.deliver(2, {
        ...warmDirectoryPage,
        listing_revision: newRevision,
        next_offset: 2,
        entries: [{ ...directEntry, path: "src/stale.txt" }],
      }),
    );
    expect(screen.queryByRole("button", { name: "stale.txt" })).not.toBeInTheDocument();
    await user.click(await screen.findByRole("button", { name: enChat.doc_file_list.retry }));
    await waitFor(() => expect(channel.send).toHaveBeenCalledTimes(3));
    expect(JSON.parse(channel.send.mock.lastCall?.[0] ?? "{}")).not.toHaveProperty("cursor");
    act(() =>
      channel.deliver(3, {
        ...warmDirectoryPage,
        listing_revision: newRevision,
        entries: [{ ...directEntry, path: "src/current.txt" }],
      }),
    );
    expect(await screen.findByRole("button", { name: "current.txt" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "report.txt" })).not.toBeInTheDocument();
  });

  it("searches unopened folders on the warm connection without resolving file identities", async () => {
    const { client, browserHttp } = prepareDirectDirectory();
    renderList(client);
    await screen.findByRole("button", { name: "src" });
    const channel = await openedDirectoryChannel();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "report" } });
    await waitFor(() => expect(channel.send).toHaveBeenCalledTimes(1));
    act(() =>
      channel.deliver(1, {
        path: "",
        entries: [],
        next_offset: 2,
        has_more: true,
        next_cursor: "root_search_2",
      }),
    );
    await waitFor(() => expect(channel.send).toHaveBeenCalledTimes(2));
    act(() =>
      channel.deliver(2, { path: "", entries: rootDirectory.entries, next_offset: 3, has_more: false }),
    );
    await waitFor(() => expect(channel.send).toHaveBeenCalledTimes(3));
    act(() => channel.deliver(3, warmDirectoryPage));
    expect(await screen.findByRole("button", { name: "report.txt" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "File actions src/report.txt" })).toBeInTheDocument();
    expect(
      channel.send.mock.calls.map(([text]) => {
        const { path, cursor, op } = JSON.parse(text);
        return { path, cursor, op };
      }),
    ).toEqual([
      { op: "directories.list", path: "" },
      { op: "directories.list", path: "", cursor: "root_search_2" },
      { op: "directories.list", path: "src" },
    ]);
    expect(
      projectFileApi.reviewPage.mock.calls.map(([request]) => [request.action, request.relative_path]),
    ).toEqual([["workspace_files", "."]]);
    expect(browserHttp.mock.calls.filter(([url]) => url.endsWith("/workspace-item"))).toEqual([]);
  });

  it("shows a remote text match from the shared peer without fetching candidate contents over HTTPS", async () => {
    const { client, browserHttp } = prepareDirectDirectory({ supportsSearch: true });
    renderList(client);
    await screen.findByRole("button", { name: "src" });
    const channel = await openedDirectoryChannel();
    fireEvent.change(screen.getByRole("combobox", { name: enChat.doc_file_list.search_mode }), {
      target: { value: "content" },
    });
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "a+b" } });
    await waitFor(() => expect(channel.send).toHaveBeenCalledTimes(1));
    act(() =>
      channel.deliver(1, {
        path: "",
        entries: rootDirectory.entries,
        next_offset: rootDirectory.entries.length,
        has_more: false,
      }),
    );
    await waitFor(() => expect(channel.send).toHaveBeenCalledTimes(2));
    act(() => channel.deliver(2, warmDirectoryPage));
    await waitFor(() => expect(channel.send).toHaveBeenCalledTimes(3));
    expect(JSON.parse(channel.send.mock.lastCall?.[0] ?? "{}")).toEqual({
      id: 3,
      op: "file.search",
      search: { query: "a+b", paths: ["src/report.txt"] },
    });
    const revision = "a".repeat(64);
    act(() =>
      channel.deliver(3, {
        files: [
          {
            path: "src/report.txt",
            failed: false,
            truncated: true,
            content_revision: revision,
            matches: [
              {
                line: 2,
                offset: 16003,
                snippet: "🙂 A+B here",
                snippet_offset: 3,
                match_length: 3,
                window_offset: 16000,
                column: 4,
              },
            ],
          },
        ],
      }),
    );
    fireEvent.click(await screen.findByRole("button", { name: /src\/report.txt:2.*A\+B here/ }));
    expect(useDocModeStore.getState().locationBySession["session-1"]).toMatchObject({
      line: 2,
      text: "A+B",
      window: { revision, byteOffset: 16000, matchOffset: 3, column: 4 },
    });
    expect(projectFileApi.reviewPage.mock.calls.map(([request]) => request.action)).toEqual([
      "workspace_files",
    ]);
    expect(browserHttp.mock.calls.filter(([url]) => url.endsWith("/workspace-item"))).toEqual([]);
  });

  it.each(["Copy to project", "Move to project"])(
    "discards a delayed %s resolver on workspace switch without opening the old action",
    async (action) => {
      let finish: ((response: Response) => void) | undefined;
      const { client, browserHttp } = prepareDirectDirectory({
        resolveItem: () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      });
      const view = renderList(client);
      const user = userEvent.setup();
      const root = await screen.findByRole("button", { name: "src" });
      const channel = await openedDirectoryChannel();
      await user.click(root);
      await waitFor(() => expect(channel.send).toHaveBeenCalledOnce());
      act(() => channel.deliver(1, warmDirectoryPage));
      await user.click(await screen.findByRole("button", { name: "File actions src/report.txt" }));
      await user.click(await screen.findByRole("menuitem", { name: action }));
      await waitFor(() => expect(finish).toBeTypeOf("function"));
      const signal = browserHttp.mock.calls.find(([url]) => url.endsWith("/workspace-item"))?.[1].signal;
      expect(signal?.aborted).toBe(false);
      view.rerender(fileList(client, "ws-2"));
      expect(signal?.aborted).toBe(true);
      await act(async () => finish?.(Response.json(resolvedEntry)));
      expect(screen.queryByRole("dialog", { name: action })).not.toBeInTheDocument();
      expect(handoffApi.startWorkspaceHandoff).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      "reports another entry type",
      () => Response.json({ ...resolvedEntry, directory: true, size: undefined }),
    ],
    ["is unsupported", () => Response.json({ error: "unsupported" }, { status: 501 })],
  ] as const)(
    "switches a warm child back to registered HTTPS identities when the resolver %s",
    async (_kind, response) => {
      const { client } = prepareDirectDirectory({ resolveItem: () => Promise.resolve(response()) });
      renderList(client);
      const user = userEvent.setup();
      const root = await screen.findByRole("button", { name: "src" });
      const channel = await openedDirectoryChannel();
      await user.click(root);
      await waitFor(() => expect(channel.send).toHaveBeenCalledOnce());
      act(() => channel.deliver(1, warmDirectoryPage));
      await user.click(await screen.findByRole("button", { name: "File actions src/report.txt" }));
      await user.click(await screen.findByRole("menuitem", { name: "Move or rename" }));
      expect(await screen.findByRole("button", { name: "File actions src/server.txt" })).toBeInTheDocument();
      expect(screen.queryByRole("dialog", { name: "Move or rename" })).not.toBeInTheDocument();
      expect(channel.send).toHaveBeenCalledOnce();
    },
  );

  it("keeps authoritative child listing when the cached runtime lacks the selected-item capability", async () => {
    const { client, browserHttp } = prepareDirectDirectory({ supportsItem: false });
    renderList(client);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "src" }));
    expect(await screen.findByRole("button", { name: "File actions src/server.txt" })).toBeInTheDocument();
    expect(
      projectFileApi.reviewPage.mock.calls.map(([request]) => [request.relative_path, request.offset]),
    ).toEqual([
      [".", 0],
      ["src", 0],
    ]);
    expect(DirectoryPeer.active).toEqual([]);
    expect(browserHttp).not.toHaveBeenCalled();
  });
});

it.each([
  { directory: false, sameHost: true },
  { directory: false, sameHost: false },
  { directory: true, sameHost: true },
  { directory: true, sameHost: false },
])(
  "finishes a move after the destination confirms the copy ($directory, $sameHost)",
  async ({ directory, sameHost }) => {
    prepareHandoffFixture(directory, sameHost);
    const sourceProjectId = "efefefef-efef-4fef-8fef-efefefefefef";
    if (sameHost) {
      session.current.files.tasks = [];
      session.current.files.directories = [
        {
          project_resource_id: sourceProjectId,
          daemon_id: "host-a",
          runtime_id: sourceRuntimeId,
          path: "/work",
        },
      ];
      projectFileApi.getWorkspaceFileOperationCapabilities.mockResolvedValue({
        workspace_file_operations_supported: true,
        workspace_file_selection_supported: true,
      });
      projectFileApi.reviewPage.mockImplementation(async () => ({
        path: "/work",
        entries: session.current.entries,
        file_operations_supported: true,
        file_operation_identity_supported: true,
      }));
    }
    let confirmed: string | undefined;
    let releaseStatus: (() => void) | undefined;
    handoffApi.startWorkspaceHandoff.mockImplementation(async (_wsId, request, intent) => {
      const sourceId = sameHost ? request.source.project_resource_id : request.source.task_id;
      if (
        sourceId !== (sameHost ? sourceProjectId : sourceTaskId) ||
        request.source.file_id !== fileId ||
        request.destination.runtime_id !== targetRuntimeId ||
        request.prepare_folder_move !== (directory ? true : undefined) ||
        intent !== "move"
      )
        throw new Error("Wrong move selection");
      return { id: request.id, state: "receiving" };
    });
    handoffApi.getWorkspaceHandoff.mockImplementation(
      (_wsId, id) =>
        new Promise((resolve) => {
          releaseStatus = () => {
            confirmed = id;
            resolve({ id, state: "copied" });
          };
        }),
    );
    handoffApi.completeWorkspaceHandoffMove.mockImplementation(async (wsId, id) => {
      if (wsId !== "ws-1" || id !== confirmed) throw new Error("Move started before copy confirmation");
      return { id, state: "moved" };
    });
    renderList(newClient());
    const user = userEvent.setup();
    await openHandoffFromFileActions(user, "Move to project");
    await chooseHandoffTarget(user);
    expect(screen.queryByRole("option", { name: "/work/ · Source runtime" })).not.toBeInTheDocument();
    expect(screen.queryByRole("option", { name: "/offline · Offline runtime" })).not.toBeInTheDocument();
    expect(screen.queryByRole("option", { name: "/other · Other runtime" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Move" }));
    await screen.findByText(enChat.workspace_handoff.receiving);
    expect(handoffApi.completeWorkspaceHandoffMove).not.toHaveBeenCalled();
    await waitFor(() => expect(releaseStatus).toBeTypeOf("function"), { timeout: 3000 });
    releaseStatus?.();
    if (directory) {
      expect(await screen.findByText(enChat.workspace_handoff.move_ready)).toBeInTheDocument();
      expect(handoffApi.completeWorkspaceHandoffMove).not.toHaveBeenCalled();
      await user.click(screen.getByRole("button", { name: enChat.workspace_handoff.finish_move }));
    }

    expect(await screen.findByText(enChat.workspace_handoff.moved)).toBeInTheDocument();
    expect(handoffApi.completeWorkspaceHandoffMove).toHaveBeenCalledTimes(1);
  },
);

it("shows a direct move receipt without making a separate completion request", async () => {
  prepareHandoffFixture();
  handoffApi.startWorkspaceHandoff.mockImplementation(async (_wsId, request, intent) => {
    if (intent !== "move") throw new Error("Missing move intent");
    return { id: request.id, state: "moved", result: { moved: true } };
  });
  renderList(newClient());
  const user = userEvent.setup();
  await openHandoffFromFileActions(user, "Move to project");
  await chooseHandoffTarget(user);
  await user.click(screen.getByRole("button", { name: "Move" }));
  expect(await screen.findByText(enChat.workspace_handoff.moved_directly)).toBeInTheDocument();
  expect(screen.queryByText(enChat.workspace_handoff.moved)).not.toBeInTheDocument();
  expect(handoffApi.completeWorkspaceHandoffMove).not.toHaveBeenCalled();
});

it("keeps the destination copy and shows that a changed source was retained", async () => {
  prepareHandoffFixture();
  handoffApi.startWorkspaceHandoff.mockImplementation(async (_wsId, request) => ({
    id: request.id,
    state: "copied",
  }));
  handoffApi.completeWorkspaceHandoffMove.mockImplementation(async (_wsId, id) => ({
    id,
    state: "copied",
    error: "workspace_handoff_source_rejected",
  }));
  renderList(newClient());
  const user = userEvent.setup();
  await openHandoffFromFileActions(user, "Move to project");
  await chooseHandoffTarget(user);
  await user.click(screen.getByRole("button", { name: "Move" }));

  expect(await screen.findByText(enChat.workspace_handoff.move_source_retained)).toBeInTheDocument();
  expect(screen.queryByText(enChat.workspace_handoff.moved)).not.toBeInTheDocument();
  expect(
    screen.queryByRole("button", { name: enChat.workspace_handoff.finish_move }),
  ).not.toBeInTheDocument();
});

it("pauses a closed move and reconciles an unconfirmed finish only on explicit input using the same ID", async () => {
  prepareHandoffFixture();
  let originalId: string | undefined;
  let finishCount = 0;
  let publish: (() => void) | undefined;
  handoffApi.startWorkspaceHandoff.mockImplementation(
    (_wsId, request) =>
      new Promise((resolve) => {
        originalId = request.id;
        publish = () => resolve({ id: request.id, state: "copied" });
      }),
  );
  handoffApi.completeWorkspaceHandoffMove.mockImplementation(async (_wsId, id) => {
    if (id !== originalId) throw new Error("Move receipt belongs to another copy");
    finishCount++;
    if (finishCount === 1) throw new TypeError("Move response lost");
    return { id, state: "moved" };
  });
  renderList(newClient());
  const user = userEvent.setup();
  await openHandoffFromFileActions(user, "Move to project");
  await chooseHandoffTarget(user);
  await user.click(screen.getByRole("button", { name: "Move" }));
  await waitFor(() => expect(publish).toBeTypeOf("function"));
  await user.keyboard("{Escape}");
  await waitFor(() =>
    expect(screen.queryByRole("dialog", { name: "Move to project" })).not.toBeInTheDocument(),
  );
  await act(async () => publish?.());

  await openHandoffFromFileActions(user);
  await user.keyboard("{Escape}");
  await openHandoffFromFileActions(user, "Move to project");
  expect(await screen.findByText(enChat.workspace_handoff.move_ready)).toBeInTheDocument();
  expect(handoffApi.completeWorkspaceHandoffMove).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: enChat.workspace_handoff.finish_move }));
  expect(await screen.findByText(enChat.workspace_handoff.move_source_unknown)).toBeInTheDocument();
  expect(handoffApi.completeWorkspaceHandoffMove).toHaveBeenCalledTimes(1);

  await user.click(screen.getByRole("button", { name: enChat.workspace_handoff.finish_move }));
  expect(await screen.findByText(enChat.workspace_handoff.moved)).toBeInTheDocument();
  expect(handoffApi.startWorkspaceHandoff).toHaveBeenCalledTimes(1);
  expect(handoffApi.cancelWorkspaceHandoff).not.toHaveBeenCalled();
});

it.each([false, true])("recovers a move after the Files panel unmounts ($directory)", async (directory) => {
  prepareHandoffFixture(directory, false);
  let copied = false;
  handoffApi.startWorkspaceHandoff.mockImplementation(async (_wsId, request) => ({
    id: request.id,
    state: "receiving",
  }));
  handoffApi.getWorkspaceHandoff.mockImplementation(async (_wsId, id) => ({
    id,
    state: copied ? "copied" : "receiving",
  }));
  handoffApi.completeWorkspaceHandoffMove
    .mockRejectedValueOnce(new TypeError("Move response lost"))
    .mockImplementationOnce(async (_wsId, id) => ({ id, state: "moved" }));
  let panel = renderList(newClient());
  const user = userEvent.setup();
  await openHandoffFromFileActions(user, "Move to project");
  await chooseHandoffTarget(user);
  await user.click(screen.getByRole("button", { name: "Move" }));
  await screen.findByText(enChat.workspace_handoff.receiving);
  const originalId = handoffApi.startWorkspaceHandoff.mock.calls[0]?.[1].id;
  expect(originalId).toBeTruthy();
  expect(handoffApi.startWorkspaceHandoff.mock.calls[0]?.[1].destination.path).toBe("/registered");

  panel.unmount();
  copied = true;
  panel = renderList(newClient());
  await openHandoffFromFileActions(user, "Move to project");
  expect(await screen.findByText(enChat.workspace_handoff.move_ready)).toBeInTheDocument();
  expect(handoffApi.completeWorkspaceHandoffMove).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: enChat.workspace_handoff.finish_move }));
  expect(await screen.findByText(enChat.workspace_handoff.move_source_unknown)).toBeInTheDocument();

  panel.unmount();
  renderList(newClient());
  await openHandoffFromFileActions(user, "Move to project");
  expect(await screen.findByText(enChat.workspace_handoff.move_source_unknown)).toBeInTheDocument();
  expect(handoffApi.completeWorkspaceHandoffMove).toHaveBeenCalledTimes(1);
  await user.click(screen.getByRole("button", { name: enChat.workspace_handoff.finish_move }));
  expect(await screen.findByText(enChat.workspace_handoff.moved)).toBeInTheDocument();
  expect(handoffApi.startWorkspaceHandoff).toHaveBeenCalledTimes(1);
  expect(handoffApi.completeWorkspaceHandoffMove.mock.calls).toEqual([
    ["ws-1", originalId],
    ["ws-1", originalId],
  ]);
  expect(handoffApi.getWorkspaceHandoff.mock.calls.every(([, id]) => id === originalId)).toBe(true);
});

it("recovers a file copy without merging it with a move of the same item", async () => {
  prepareHandoffFixture();
  handoffApi.startWorkspaceHandoff.mockImplementation(async (_wsId, request) => ({
    id: request.id,
    state: "copied",
  }));
  handoffApi.getWorkspaceHandoff.mockImplementation(async (_wsId, id) => ({ id, state: "copied" }));
  const panel = renderList(newClient());
  const user = userEvent.setup();
  await openHandoffFromFileActions(user);
  await chooseHandoffTarget(user);
  await user.click(screen.getByRole("button", { name: "Copy" }));
  expect(await screen.findByText(enChat.workspace_handoff.copied)).toBeInTheDocument();
  const originalId = handoffApi.startWorkspaceHandoff.mock.calls[0]?.[1].id;
  expect(originalId).toBeTruthy();

  panel.unmount();
  renderList(newClient());
  await openHandoffFromFileActions(user);
  expect(await screen.findByText(enChat.workspace_handoff.copied)).toBeInTheDocument();
  expect(handoffApi.getWorkspaceHandoff).toHaveBeenCalledWith("ws-1", originalId, expect.any(AbortSignal));
  await user.keyboard("{Escape}");
  await openHandoffFromFileActions(user, "Move to project");
  expect(screen.queryByText(enChat.workspace_handoff.move_ready)).not.toBeInTheDocument();
  expect(handoffApi.startWorkspaceHandoff).toHaveBeenCalledTimes(1);
  expect(handoffApi.completeWorkspaceHandoffMove).not.toHaveBeenCalled();
});
