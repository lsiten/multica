// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent, waitFor, act, within } from "@testing-library/react";
import { I18nProvider } from "@multica/core/i18n/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import enCommon from "../../locales/en/common.json";
import enChat from "../../locales/en/chat.json";
import { useDocModeStore, useWorkspaceFileEditStore } from "@multica/core/chat";
import { chatSessionFilesOptions } from "@multica/core/chat/queries";
import { workspaceKeys } from "@multica/core/workspace/queries";
import { IssuePeekActionsContext, type IssuePeekActions } from "../../issues/surface/peek-context";
import type { ChatSessionFilesResponse, RuntimeDevice } from "@multica/core/types";
import { DocModeSurface } from "./doc-mode-surface";
import { applyReviewFileEdit, requestReviewPage } from "../../platform/local-review-pages";
import { receiveWorkspaceDownload } from "../../platform/workspace-download";
import { ApiClient, ApiError, setApiInstance } from "@multica/core/api";
import { runtimeListOptions } from "@multica/core/runtimes/queries";
import { warmWorkspaceReviewPeer } from "../../platform/workspace-review-peers";
import { refreshWorkspaceDirectoryChanges } from "./workspace-directory-changes";

const TEST_RESOURCES = { en: { common: enCommon, chat: enChat } };
const FILE_REVISION = "a".repeat(64);
beforeEach(() => useWorkspaceFileEditStore.setState({ pending: {} }));

async function saveCheckpoint(note = "") {
  fireEvent.click(screen.getByRole("button", { name: "Save checkpoint" }));
  const dialog = await screen.findByRole("alertdialog");
  if (note) {
    fireEvent.change(
      within(dialog).getByRole("textbox", { name: "Checkpoint name" }),
      { target: { value: note } },
    );
  }
  fireEvent.click(
    within(dialog).getByRole("button", { name: "Save checkpoint" }),
  );
}

// The doc-mode surface reads the session's task (to resolve the work_dir) and
// then fetches the file body through the review transport. A hoisted mutable
// mock steers the file content — including the truncation signal — so the test
// can assert the surface reports a truncated preview (with the full size)
// instead of silently cutting the text, and hides the notice when complete.
const session = vi.hoisted(() => ({
  current: {
    files: { workspace_id: "ws-1", attachments: [], tasks: [], repos: [] } as ChatSessionFilesResponse,
    content: {
      text: "hello",
      encoding: "utf8" as const,
      offset: 0,
      next_offset: 5,
      size: 102400,
      has_more: true,
    },
  },
}));

vi.mock("@multica/core/chat/queries", async () => {
  const actual = await vi.importActual<typeof import("@multica/core/chat/queries")>("@multica/core/chat/queries");
  return {
    ...actual,
    chatSessionFilesOptions: (wsId: string, sessionId: string) => ({
      queryKey: ["chat", wsId, "session-files", sessionId] as const,
      queryFn: () => Promise.resolve(session.current.files),
      enabled: !!wsId && !!sessionId,
      staleTime: 15_000,
    }),
  };
});

vi.mock("../../platform/local-review-pages", async () => {
  const actual = await vi.importActual<typeof import("../../platform/local-review-pages")>("../../platform/local-review-pages");
  return {
    ...actual,
    applyReviewFileEdit: vi.fn().mockResolvedValue({ conflict: false }),
    // Only the "file_content" action is exercised for a workspace_file doc; the
    // content versions hooks are disabled (ref.kind !== "workspace_file"), so no
    // other review action is requested here.
    requestReviewPage: vi.fn((input: { relative_path?: string }) =>
      Promise.resolve({ path: input.relative_path ?? ".", content: session.current.content })),
  };
});

vi.mock("../../platform/workspace-download", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../platform/workspace-download")>(),
  receiveWorkspaceDownload: vi.fn(),
}));

// A controllable signed-in user: the Edit affordance is gated on a member (the
// backend record handler also gates on requireUserID only), so the test drives
// it directly rather than booting the whole auth store.
const authState = vi.hoisted(() => ({ user: null as unknown }));
vi.mock("@multica/core/auth", () => ({
  useAuthStore: Object.assign(
    (selector?: (state: { user: unknown }) => unknown) =>
      selector ? selector({ user: authState.user }) : { user: authState.user },
    { getState: () => ({ user: authState.user, status: authState.user ? "authenticated" : "unauthenticated" }), subscribe: () => () => undefined },
  ),
  registerAuthStore: vi.fn(),
  createAuthStore: vi.fn(),
}));

// The content-versions data layer, steered per test so the edit flow can exercise
// success, a 409 conflict, and rollback without a live server.
const cvs = vi.hoisted(() => ({
  current: null as null | Record<string, unknown>,
  versions: [] as unknown[],
  // The record mutation's async fn: default resolves; a test overrides it to
  // reject (409) to drive the conflict path.
  record: null as null | ((input: Record<string, unknown>) => Promise<unknown>),
  delete: null as null | ((input: Record<string, unknown>) => Promise<void>),
}));
vi.mock("@multica/core/chat", async (importOriginal) => ({
  ...await importOriginal<typeof import("@multica/core/chat")>(),
  useDocumentCurrentContent: () => ({
    data: cvs.current ? { ...cvs.current, owner_revision: cvs.current.owner_revision ?? cvs.current.revision } : undefined,
    isLoading: false,
    isError: false,
    refetch: () => {},
  }),
}));
vi.mock("@multica/core/chat/document-content-version-queries", () => ({
  documentContentVersionKeys: {
    all: (wsId: string) => ["document-content-versions", wsId] as const,
    current: (wsId: string, ref: { id: string; kind: string }) =>
      ["document-content-versions", wsId, ref.kind, ref.id, "current"] as const,
    list: (wsId: string, ref: { id: string; kind: string }) =>
      ["document-content-versions", wsId, ref.kind, ref.id, "list"] as const,
    single: (wsId: string, ref: { id: string; kind: string }, revision: number) =>
      ["document-content-versions", wsId, ref.kind, ref.id, revision] as const,
  },
  useDocumentContentVersions: () => ({
    data: cvs.versions,
    isLoading: false,
  }),
  useRecordDocumentContentVersion: () => ({
    mutateAsync: (vars: {
      ref: unknown;
      input: Record<string, unknown>;
    }) =>
      cvs.record ? cvs.record(vars.input) : Promise.resolve(cvs.current),
    isPending: false,
  }),
  useRollbackDocumentContentVersion: () => ({
    mutate: () => Promise.resolve(),
  }),
  useDeleteDocumentContentVersion: () => ({
    mutateAsync: (input: Record<string, unknown>) =>
      cvs.delete ? cvs.delete(input) : Promise.resolve(),
  }),
}));

// CodeMirror owns a contenteditable surface. This harness keeps the test at the
// doc-mode wiring boundary while exercising the same source-editor contract.
vi.mock("../../editor", async () => {
  const actual = await vi.importActual<typeof import("../../editor")>("../../editor");
  return {
    ...actual,
    CodeMirrorEditor: ({
    value,
    label,
    onChange,
  }: {
    value: string;
    label: string;
    onChange: (content: string) => void;
  }) => (
    <div
      data-testid="doc-edit-input"
      role="textbox"
      aria-label={label}
      contentEditable
      suppressContentEditableWarning
      onInput={(event) => onChange(event.currentTarget.textContent ?? "")}
    >
      {value}
    </div>
  ),
  };
});

function editDocument(value: string) {
  const editor = screen.getByTestId("doc-edit-input");
  editor.textContent = value;
  fireEvent.input(editor);
}

function newClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

function openWorkspaceDoc() {
  useDocModeStore.getState().openDoc("session-1", {
    kind: "workspace_file",
    id: "task-1:src/app.ts",
    label: "src/app.ts",
    sessionId: "session-1",
    taskId: "task-1",
    runtimeId: "rt-1",
    relativePath: "src/app.ts",
  });
}

it("previews a project directory file without a run and keeps it read-only", async () => {
  session.current.files = {
    ...session.current.files,
    tasks: [],
    directories: [{ project_resource_id: "resource-1", daemon_id: "daemon-1", runtime_id: "rt-1", path: "/project" }],
  };
  useDocModeStore.getState().openDoc("session-1", {
    kind: "workspace_file", id: "resource:resource-1:README.md", sessionId: "session-1",
    projectResourceId: "resource-1", relativePath: "README.md",
  });

  renderSurface();

  expect(await screen.findByText("hello")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: enChat.doc_mode.edit })).not.toBeInTheDocument();
});

function renderSurface(client = newClient(), sessionId = "session-1", reactStrictMode = false, peek: IssuePeekActions | null = null) {
  return render(
    <QueryClientProvider client={client}>
      <I18nProvider locale="en" resources={TEST_RESOURCES}>
        <IssuePeekActionsContext.Provider value={peek}>
          <DocModeSurface wsId="ws-1" sessionId={sessionId} />
        </IssuePeekActionsContext.Provider>
      </I18nProvider>
    </QueryClientProvider>,
    { reactStrictMode },
  );
}

beforeEach(() => {
  vi.mocked(applyReviewFileEdit).mockClear();
  vi.mocked(requestReviewPage).mockClear();
  vi.mocked(receiveWorkspaceDownload).mockReset();
  Object.defineProperty(window, "desktopAPI", { configurable: true, value: undefined });
  vi.mocked(requestReviewPage).mockImplementation((input) =>
    Promise.resolve({ path: input.relative_path ?? ".", content: session.current.content }),
  );
  cvs.current = null;
  cvs.versions = [];
  cvs.record = null;
  cvs.delete = null;
  authState.user = null;
  useDocModeStore.setState({
    activeBySession: {},
    workingBySession: {},
    diffViewBySession: {},
    draftsByDocument: {},
  });
  session.current = {
    files: {
      workspace_id: "ws-1",
      project_id: "proj-1",
      attachments: [],
      tasks: [
        { id: "task-1", runtime_id: "rt-1", work_dir: "/work", created_at: "2026-01-01" } as never,
      ],
      repos: [],
    },
    content: {
      text: "hello",
      encoding: "utf8",
      offset: 0,
      next_offset: 5,
      size: 102400,
      has_more: true,
    },
  };
});

describe("DocModeSurface (workspace_file body + truncation notice)", () => {
  it.each([
    ["task", { taskId: "task-1", workDir: "/work" }, { task_id: "task-1", path: "/work" }],
    ["project directory", { projectResourceId: "project-directory", workDir: "/project" }, { project_resource_id: "project-directory", path: "/project" }],
  ] as const)("offers an explicit download for a stable %s file without readable preview content", async (_name, binding, expected) => {
    authState.user = { id: "member" };
    const file = {
      kind: "workspace_file", id: "binary", label: "image.bin", fileId: "stable-id",
      sessionId: "session-1", runtimeId: "rt-1", relativePath: "assets/image.bin", ...binding,
    } as const;
    useDocModeStore.getState().openDoc("session-1", file);
    vi.mocked(requestReviewPage).mockRejectedValue(new Error("Binary file has no text preview"));
    const pending = Promise.withResolvers<Blob>();
    vi.mocked(receiveWorkspaceDownload).mockReturnValue(pending.promise);
    renderSurface();

    const button = await screen.findByRole("button", { name: enChat.doc_mode.download });
    expect(receiveWorkspaceDownload).not.toHaveBeenCalled();
    fireEvent.click(button);
    expect(receiveWorkspaceDownload).toHaveBeenCalledExactlyOnceWith("ws-1", {
      ...expected, file_id: "stable-id", runtime_id: "rt-1",
    }, expect.any(AbortSignal));
    const signal = vi.mocked(receiveWorkspaceDownload).mock.calls[0]?.[2];
    expect(signal?.aborted).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: enChat.doc_mode.cancel_download }));
    expect(signal?.aborted).toBe(true);
    expect(screen.getByRole("button", { name: enChat.doc_mode.download })).toBeInTheDocument();
    await act(async () => pending.resolve(new Blob()));
  });

  it("aborts a pending download when the document changes and suppresses any late save", async () => {
    authState.user = { id: "member" };
    const file = {
      kind: "workspace_file", id: "binary", label: "old.bin", fileId: "old-id",
      sessionId: "session-1", runtimeId: "rt-1", taskId: "task-1", relativePath: "old.bin",
    } as const;
    useDocModeStore.getState().openDoc("session-1", file);
    const pending = Promise.withResolvers<Blob>();
    vi.mocked(receiveWorkspaceDownload).mockReturnValue(pending.promise);
    const createObjectURL = vi.fn(() => "blob:test");
    class TestURL extends URL {
      static createObjectURL = createObjectURL;
    }
    vi.stubGlobal("URL", TestURL);
    try {
      const client = newClient();
      const projection = Promise.withResolvers<ChatSessionFilesResponse>();
      const loading = client.prefetchQuery({
        ...chatSessionFilesOptions("ws-1", "session-1"),
        queryFn: () => projection.promise,
      });
      renderSurface(client);
      expect(screen.queryByRole("button", { name: enChat.doc_mode.download })).toBeNull();
      await act(async () => {
        projection.resolve(session.current.files);
        await loading;
      });
      fireEvent.click(await screen.findByRole("button", { name: enChat.doc_mode.download }));
      expect(receiveWorkspaceDownload).toHaveBeenCalledExactlyOnceWith("ws-1", {
        runtime_id: "rt-1", task_id: "task-1", path: "/work", file_id: "old-id",
      }, expect.any(AbortSignal));
      const signal = vi.mocked(receiveWorkspaceDownload).mock.calls[0]?.[2];
      expect(signal?.aborted).toBe(false);
      act(() => {
        useDocModeStore.getState().openDoc("session-1", { ...file, id: "next", fileId: "next-id", relativePath: "next.bin" });
      });
      expect(signal?.aborted).toBe(true);
      await act(async () => pending.resolve(new Blob()));
      expect(createObjectURL).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: enChat.doc_mode.download })).toBeInTheDocument();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(["saved", "conflict", "failed"] as const)("keeps the newly selected document draft when an earlier workspace save returns %s", async (outcome) => {
    session.current.content = { ...session.current.content, has_more: false };
    let finish: () => void = () => { throw new Error("Save not started"); };
    vi.mocked(applyReviewFileEdit).mockImplementationOnce(() => new Promise((resolve, reject) => {
      finish = () => outcome === "failed"
        ? reject(new Error("Save unavailable"))
        : resolve({ file_path: "src/app.ts", merged: true, conflict: outcome === "conflict", bytes: 10, new_content: "submitted draft" });
    }));
    openWorkspaceDoc();
    renderSurface();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    editDocument("submitted draft");
    fireEvent.click(screen.getByRole("button", { name: "Apply to workspace file" }));
    const nextDocument = {
      kind: "workspace_file", id: "task-1:src/next.ts", label: "src/next.ts",
      sessionId: "session-1", taskId: "task-1", runtimeId: "rt-1", relativePath: "src/next.ts",
    } as const;
    act(() => {
      useDocModeStore.getState().setDocumentDraft(nextDocument, {
        kind: "workspace_file", content: "next document draft", baseContent: "hello",
      });
      useDocModeStore.getState().openDoc("session-1", nextDocument);
    });
    expect(screen.getByRole("textbox", { name: "src/next.ts" })).toHaveTextContent("next document draft");

    await act(async () => finish());

    expect(screen.getByRole("textbox", { name: "src/next.ts" })).toHaveTextContent("next document draft");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
  it("retains text entered while a workspace save is pending and rebases its next save on the submitted draft", async () => {
    session.current.content = { ...session.current.content, has_more: false };
    let finish: () => void = () => { throw new Error("Save not started"); };
    vi.mocked(applyReviewFileEdit).mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve({ file_path: "src/app.ts", merged: true, conflict: false, bytes: 10, new_content: "submitted draft" });
    }));
    openWorkspaceDoc();
    renderSurface();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    editDocument("submitted draft");
    fireEvent.click(screen.getByRole("button", { name: "Apply to workspace file" }));
    editDocument("newer unpublished draft");

    await act(async () => finish());

    expect(screen.getByTestId("doc-edit-input")).toHaveTextContent("newer unpublished draft");
    expect(Object.values(useDocModeStore.getState().draftsByDocument)).toContainEqual({ kind: "workspace_file", content: "newer unpublished draft", baseContent: "submitted draft" });
  });
  it("reveals the exact body-search occurrence in source and returns to preview", async () => {
    session.current.content = { ...session.current.content, text: "hello\nhello second", has_more: false };
    openWorkspaceDoc();
    const doc = useDocModeStore.getState().activeBySession["session-1"];
    if (!doc) throw new Error("Expected the opened fixture");
    useDocModeStore.getState().openDoc("session-1", doc, { offset: 6, text: "hello", line: 2 });
    const view = renderSurface();
    const mark = await screen.findByText("hello", { selector: "mark" });
    expect(mark.previousSibling?.textContent).toBe("hello\n");
    expect(mark.nextSibling?.textContent).toBe(" second");
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    await waitFor(() => expect(view.container.querySelector("mark")).toBeNull());
  });

  it("reports a changed source instead of highlighting a different occurrence", async () => {
    session.current.content = { ...session.current.content, text: "hello\nchanged second", has_more: false };
    openWorkspaceDoc();
    const doc = useDocModeStore.getState().activeBySession["session-1"];
    if (!doc) throw new Error("Expected the opened fixture");
    useDocModeStore.getState().openDoc("session-1", doc, { offset: 6, text: "hello", line: 2 });
    const view = renderSurface();
    expect(await screen.findByRole("alert")).toHaveTextContent(enChat.doc_file_list.content_changed);
    expect(view.container.querySelector("mark")).toBeNull();
  });

  it("renders the file body resolved from the session task's work_dir", async () => {
    openWorkspaceDoc();
    renderSurface();
    // The workspace-file content query resolves through the mocked transport.
    await screen.findByText("hello");
  });

  it("merges against the edit-start body after the workspace file refreshes", async () => {
    session.current.content = {
      ...session.current.content,
      size: 5,
      has_more: false,
    };
    const client = newClient();
    openWorkspaceDoc();
    renderSurface(client);
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    editDocument("my file draft");
    session.current.content = {
      ...session.current.content,
      text: "other writer",
    };
    await act(async () => { await client.invalidateQueries({ queryKey: ["chat-workspace-file-content"] }); });
    act(() => useDocModeStore.getState().setWorking("session-1", true));
    expect(screen.getByTestId("doc-edit-input")).toHaveTextContent("my file draft");
    fireEvent.click(screen.getByRole("button", { name: "Apply to workspace file" }));
    await waitFor(() => expect(applyReviewFileEdit).toHaveBeenCalledWith(expect.objectContaining({
      edit_base: "hello", edit_new: "my file draft",
    })));
  });

  it("shows a truncation notice with the full size when the preview is cut", async () => {
    openWorkspaceDoc();
    renderSurface();
    await screen.findByText("hello");
    // has_more true + size 102400 → "Preview truncated — full file is 100 KB".
    expect(
      screen.getByText(enChat.doc_mode.truncated.replace("{{total}}", "100 KB")),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Edit" })).not.toBeInTheDocument();
    expect(requestReviewPage).toHaveBeenCalledTimes(1);
    expect(requestReviewPage).toHaveBeenCalledWith(
      expect.objectContaining({ action: "file_content", offset: 0, limit: 64 * 1024 }),
      expect.any(AbortSignal),
    );
    expect(screen.getByText(enChat.doc_mode.load_full_upgrade_required)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Load full content" })).not.toBeInTheDocument();
  });

  it("keeps the bounded text visible while its first page refreshes", async () => {
    const client = newClient();
    openWorkspaceDoc();
    renderSurface(client);
    await screen.findByText("hello");

    const refresh = Promise.withResolvers<Awaited<ReturnType<typeof requestReviewPage>>>();
    vi.mocked(requestReviewPage).mockReturnValueOnce(refresh.promise);
    void client.invalidateQueries({ queryKey: ["chat-workspace-file-content"] });
    await waitFor(() => expect(requestReviewPage).toHaveBeenCalledTimes(2));

    try {
      expect(screen.getByText("hello")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Edit" })).not.toBeInTheDocument();
    } finally {
      await act(async () => refresh.resolve({ path: "src/app.ts", content: session.current.content }));
    }
  });

  it("adopts a stable file ID from the bounded preview without repeating the first read", async () => {
    const fileId = "a0e1ef62-cfab-4f92-a5cd-1e8714c51f8e";
    vi.mocked(requestReviewPage).mockResolvedValue({
      path: "src/app.ts", file_id: fileId, content_revision: FILE_REVISION, content: session.current.content,
    });
    openWorkspaceDoc();
    renderSurface();

    await screen.findByRole("button", { name: "Load full content" });
    expect(useDocModeStore.getState().activeBySession["session-1"]?.fileId).toBe(fileId);
    expect(requestReviewPage).toHaveBeenCalledTimes(1);
  });

  it("aborts a full load on document navigation and ignores its late response", async () => {
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof requestReviewPage>>>();
    const continuationStarted = Promise.withResolvers<AbortSignal | undefined>();
    const original = { path: "src/app.ts", content_revision: FILE_REVISION, content: { ...session.current.content, size: 11 } };
    vi.mocked(requestReviewPage).mockImplementation(async (input, signal) => {
      if (input.relative_path !== original.path) {
        return { path: "src/next.ts", content: { ...original.content, text: "next", next_offset: 4, size: 4, has_more: false } };
      }
      if (input.offset === 0) return original;
      continuationStarted.resolve(signal);
      return pending.promise;
    });
    openWorkspaceDoc();
    renderSurface();
    fireEvent.click(await screen.findByRole("button", { name: "Load full content" }));
    const continuationSignal = await continuationStarted.promise;

    act(() => useDocModeStore.getState().openDoc("session-1", {
      kind: "workspace_file", id: "task-1:src/next.ts", sessionId: "session-1",
      taskId: "task-1", runtimeId: "rt-1", workDir: "/work", relativePath: "src/next.ts",
    }));
    expect(await screen.findByText("next")).toBeInTheDocument();
    await act(async () => pending.resolve({
      path: original.path,
      content_revision: FILE_REVISION,
      content: { ...original.content, text: " world", offset: 5, next_offset: 11, has_more: false },
    }));

    expect(screen.getByText("next")).toBeInTheDocument();
    expect(continuationSignal?.aborted).toBe(true);
  });

  it("keeps a remote Office file in the workspace viewer even if a local path bridge is present", async () => {
    const openPath = vi.fn().mockResolvedValue({ ok: true });
    Object.defineProperty(window, "desktopAPI", { configurable: true, value: { openPath } });
    useDocModeStore.getState().openDoc("session-1", {
      kind: "workspace_file", id: "remote-office", sessionId: "session-1",
      runtimeId: "remote-runtime", projectResourceId: "remote-directory", workDir: "/work", relativePath: "workbook.xlsx",
    });
    renderSurface();
    await screen.findByText("hello");
    expect(screen.queryByRole("button", { name: "Open original file" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Open in Office" })).not.toBeInTheDocument();
    expect(openPath).not.toHaveBeenCalled();
  });

  it("hides the truncation notice when the preview is complete", async () => {
    session.current.content.has_more = false;
    openWorkspaceDoc();
    renderSurface();
    await screen.findByText("hello");
    expect(
      screen.queryByText(enChat.doc_mode.truncated.replace("{{total}}", "100 KB")),
    ).not.toBeInTheDocument();
  });

  it("loads every page before enabling full workspace editing", async () => {
    vi.mocked(requestReviewPage).mockImplementation(async (input) => {
      const offset = input.action === "file_content" ? input.offset ?? 0 : 0;
      return {
        path: input.relative_path ?? ".",
        content_revision: FILE_REVISION,
        content: {
          text: offset === 0 ? "hello\r\n" : "world",
          encoding: "utf8",
          offset,
          next_offset: offset === 0 ? 7 : 12,
          size: 12,
          has_more: offset === 0,
        },
      };
    });
    openWorkspaceDoc();
    renderSurface();
    await screen.findByText("hello");
    fireEvent.click(screen.getByRole("button", { name: "Load full content" }));
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    expect(screen.queryByRole("button", { name: "Load full content" })).not.toBeInTheDocument();
    expect(requestReviewPage).toHaveBeenCalledTimes(2);
    expect(requestReviewPage).toHaveBeenLastCalledWith(
      expect.objectContaining({ action: "file_content", offset: 7, snapshot_id: FILE_REVISION }),
      expect.any(AbortSignal),
    );
    expect(await screen.findByTestId("doc-edit-input")).toHaveTextContent(/hello\s*world/);
    editDocument("complete draft");
    fireEvent.click(screen.getByRole("button", { name: "Apply to workspace file" }));
    await waitFor(() => expect(applyReviewFileEdit).toHaveBeenCalledWith(expect.objectContaining({
      edit_base: "hello\r\nworld", edit_new: "complete draft",
    })));
  });

  it("keeps the preview read-only when a later page belongs to a different file revision", async () => {
    vi.mocked(requestReviewPage).mockImplementation(async (input) => {
      const offset = input.offset ?? 0;
      return {
        path: "src/app.ts",
        content_revision: offset === 0 ? FILE_REVISION : "b".repeat(64),
        content: { ...session.current.content, offset, size: 11, text: offset === 0 ? "hello" : " there", next_offset: offset === 0 ? 5 : 11, has_more: offset === 0 },
      };
    });
    openWorkspaceDoc();
    renderSurface();
    fireEvent.click(await screen.findByRole("button", { name: "Load full content" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(enChat.doc_mode.load_full_failed);
    expect(screen.getByText("hello")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Edit" })).not.toBeInTheDocument();
  });

  it("renders source files with syntax highlighting", async () => {
    session.current.content = {
      text: "const value = 1;",
      encoding: "utf8",
      offset: 0,
      next_offset: 16,
      size: 16,
      has_more: false,
    };
    openWorkspaceDoc();
    renderSurface();
    await waitFor(() => expect(document.querySelector(".hljs-keyword")).not.toBeNull());
  });
});

describe("DocModeSurface (image attachment preview)", () => {
  it.each([null, "https://cdn.example.test/updated.png"])("previews the latest binary version, falling back to the upload when current URL is %s", async (currentUrl) => {
    cvs.current = currentUrl ? { content: null, content_url: currentUrl, content_type: "image/png", revision: 2 } : null;
    session.current.files = {
      ...session.current.files,
      attachments: [{
        id: "att-image",
        workspace_id: "ws-1",
        issue_id: null,
        comment_id: null,
        chat_session_id: "session-1",
        chat_message_id: null,
        uploader_type: "member",
        uploader_id: "u1",
        filename: "board.png",
        url: "https://cdn.example.test/board.png",
        download_url: "https://cdn.example.test/board.png",
        markdown_url: "https://cdn.example.test/board.png",
        content_type: "image/png",
        size_bytes: 128,
        created_at: "2026-01-01",
      }],
    };
    useDocModeStore.getState().openDoc("session-1", {
      kind: "attachment",
      id: "att-image",
      label: "board.png",
      contentType: "image/png",
      sessionId: "session-1",
    });
    const client = newClient();
    renderSurface(client);
    await waitFor(() => expect(client.getQueryData(["chat", "ws-1", "session-files", "session-1"])).toMatchObject({ attachments: [{ id: "att-image" }] }));
    act(() => useDocModeStore.getState().setWorking("session-1", true));
    const image = await screen.findByRole("img", { name: "board.png" });
    expect(image).toHaveAttribute("src", currentUrl ?? "https://cdn.example.test/board.png");
  });
});

describe("DocModeSurface (fast text attachment preview)", () => {
  it("reads text attachments directly instead of waiting for version history", async () => {
    const read = vi.fn().mockResolvedValue({
      text: "# Fast attachment",
      originalContentType: "text/markdown",
    });
    setApiInstance({ getAttachmentTextContent: read } as never);
    useDocModeStore.getState().openDoc("session-1", {
      kind: "attachment",
      id: "att-text",
      label: "REPORT.md",
      contentType: "text/markdown",
      sessionId: "session-1",
    });
    renderSurface();
    await screen.findByText("Fast attachment");
    expect(read).toHaveBeenCalledWith("att-text", undefined, expect.any(AbortSignal));
  });
});

describe("DocModeSurface (requirement-doc human edit)", () => {
  beforeEach(() => {
    authState.user = { id: "u1" };
    cvs.versions = [];
    cvs.record = null;
    cvs.delete = null;
    cvs.current = {
      id: "cv-1",
      owner_type: "issue",
      owner_id: "issue-1",
      revision: 1,
      content_type: "text/markdown",
      content: "# Original",
      content_url: null,
      size_bytes: 12,
      actor_type: "member",
      actor_id: "u1",
      merged: false,
      note: null,
      created_at: "2026-01-01",
    };
  });

  function openIssueDoc() {
    useDocModeStore.getState().openDoc("session-1", {
      kind: "issue",
      id: "issue-1",
      label: "Requirement",
      contentType: "text/markdown",
    });
  }

  it("offers an Edit control for a signed-in member's text document", async () => {
    openIssueDoc();
    renderSurface();
    // The Edit affordance is gated on a signed-in member + an issue's text doc.
    await screen.findByText("Edit");
    expect(screen.getByText("Edit")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: enChat.collaboration.edit_issue })).toBeNull();
  });

  function renderCollaborativeSurface() {
    const client = newClient();
    const members = workspaceKeys.members("ws-1");
    client.setQueryDefaults(members, { staleTime: Infinity });
    client.setQueryData(members, [{ workspace_id: "ws-1", user_id: "u1", name: "Author", role: "member" }]);
    const open = vi.fn();
    renderSurface(client, "session-1", false, { open, close: vi.fn(), toggle: vi.fn(), publishColumns: vi.fn() });
    return open;
  }

  it("opens the actual issue in the chat peek and keeps the document tab without saving or quoting", async () => {
    openIssueDoc();
    cvs.record = vi.fn(async () => cvs.current);
    const open = renderCollaborativeSurface();
    fireEvent.click(await screen.findByRole("button", { name: enChat.collaboration.edit_issue }));
    expect(open).toHaveBeenCalledWith("issue-1", { origin: expect.anything() });
    expect(cvs.record).not.toHaveBeenCalled();
    expect(useDocModeStore.getState().activeBySession["session-1"]).toBeNull();
    expect(useDocModeStore.getState().openBySession["session-1"]).toContainEqual(expect.objectContaining({ id: "issue-1" }));
  });

  it("prevents opening a second editor over a pending document draft", async () => {
    openIssueDoc();
    const open = renderCollaborativeSurface();
    fireEvent.click(await screen.findByRole("button", { name: enChat.doc_mode.edit }));
    editDocument("Unpublished local changes");
    const editTogether = screen.getByRole("button", { name: enChat.collaboration.edit_issue });
    expect(editTogether).toBeDisabled();
    fireEvent.click(editTogether);
    expect(open).not.toHaveBeenCalled();
    expect(screen.getByTestId("doc-edit-input")).toHaveTextContent("Unpublished local changes");
  });

  it("does not offer coediting for an issue reference from a different conversation", async () => {
    useDocModeStore.getState().openDoc("session-1", { kind: "issue", id: "issue-1", sessionId: "other" });
    renderCollaborativeSurface();
    expect(await screen.findByRole("button", { name: enChat.doc_mode.edit })).toBeVisible();
    expect(screen.queryByRole("button", { name: enChat.collaboration.edit_issue })).toBeNull();
  });

  it("offers source and preview editors for Markdown human edits", async () => {
    openIssueDoc();
    renderSurface();
    fireEvent.click(await screen.findByText("Edit"));
    expect(screen.getByText("Source")).toBeInTheDocument();
    fireEvent.click(screen.getByText("Preview"));
    await waitFor(() => expect(document.querySelector(".ProseMirror")).not.toBeNull());
  });

  it("never offers Edit for a binary (attachment) document", async () => {
    useDocModeStore.getState().openDoc("session-1", {
      kind: "attachment",
      id: "att-1",
      label: "Attachment",
      contentType: "image/png",
    });
    renderSurface();
    // The toolbar always renders; the Edit control does not (gated on kind=issue).
    await screen.findByText("Close");
    expect(screen.queryByText("Edit")).not.toBeInTheDocument();
  });

  it("commits the edit as a new version using the current revision as the optimistic lock", async () => {
    cvs.record = vi.fn(async () => cvs.current);
    openIssueDoc();
    renderSurface();
    fireEvent.click(await screen.findByText("Edit"));
    await screen.findByTestId("doc-edit-input");
    // The editor starts from the current content, not an empty buffer.
    expect(screen.getByTestId("doc-edit-input")).toHaveTextContent("# Original");
    editDocument("# Edited");
    await saveCheckpoint("Reviewed draft");
    await waitFor(() => expect(cvs.record).toHaveBeenCalled());
    expect(cvs.record).toHaveBeenCalledWith({
      content_type: "text/markdown",
      content: "# Edited",
      expected_revision: 1,
      merge: false,
      session_id: "session-1",
      note: "Reviewed draft",
    });
  });

  it("saves with the issue owner revision when it differs from the history revision", async () => {
    cvs.record = vi.fn(async () => cvs.current);
    cvs.current = { ...cvs.current, revision: 1, owner_revision: 8 };
    openIssueDoc();
    renderSurface();
    fireEvent.click(await screen.findByText("Edit"));
    editDocument("# Updated");
    await saveCheckpoint();
    await waitFor(() => expect(cvs.record).toHaveBeenCalledWith({
      content_type: "text/markdown", content: "# Updated", expected_revision: 8, merge: false, session_id: "session-1",
    }));
  });

  it("keeps an unsaved workspace-file draft across close and reopen", async () => {
    session.current.content = {
      ...session.current.content,
      size: 5,
      has_more: false,
    };
    openWorkspaceDoc();
    const view = renderSurface();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    editDocument("recoverable draft");
    const beforeUnload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(beforeUnload);
    expect(beforeUnload.defaultPrevented).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(screen.getByTestId("doc-edit-input")).toHaveTextContent("recoverable draft");
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(useDocModeStore.getState().activeBySession["session-1"]).toBeNull();
    expect(Object.values(useDocModeStore.getState().draftsByDocument)).toContainEqual(
      expect.objectContaining({ content: "recoverable draft", baseContent: "hello" }),
    );

    view.unmount();
    openWorkspaceDoc();
    renderSurface();
    expect(await screen.findByTestId("doc-edit-input")).toHaveTextContent("recoverable draft");
  });

  it("keeps the edit-start revision when a refreshed document arrives before the first save", async () => {
    cvs.record = vi.fn(async () => cvs.current);
    openIssueDoc();
    renderSurface();
    fireEvent.click(await screen.findByText("Edit"));
    editDocument("# My draft");
    cvs.current = { ...cvs.current, revision: 2, content: "# Other writer" };
    act(() => useDocModeStore.getState().setWorking("session-1", true));
    expect(screen.getByTestId("doc-edit-input")).toHaveTextContent("# My draft");
    await saveCheckpoint();
    await waitFor(() => expect(cvs.record).toHaveBeenCalledWith({
      content_type: "text/markdown", content: "# My draft", expected_revision: 1, merge: false, session_id: "session-1",
    }));
  });

  it("renders additions and removals for the selected historical document", async () => {
    cvs.current = { ...cvs.current, revision: 3, content: "common\ncurrent line" };
    cvs.versions = [cvs.current, { ...cvs.current, id: "cv-2", revision: 2, content: "common\nprevious line" }, { ...cvs.current, id: "cv-1", revision: 1, content: "common\nfirst line" }];
    openIssueDoc();
    renderSurface();
    fireEvent.click(await screen.findByRole("button", { name: "History" }));
    fireEvent.click(await screen.findByRole("button", { name: "Diff" }));
    expect(screen.getByText(/previous line/)).toHaveTextContent("- previous line");
    expect(
      screen.getAllByText(/current line/).find((element) =>
        element.textContent?.includes("+ current line")
      ),
    ).toHaveTextContent("+ current line");
    fireEvent.click(screen.getByRole("button", { name: /^v1/ }));
    fireEvent.click(screen.getByRole("button", { name: "Diff" }));
    expect(screen.queryByText(/previous line/)).not.toBeInTheDocument();
    expect(
      screen.getAllByLabelText("Diff").find((element) => element.tagName === "PRE"),
    ).toHaveTextContent("- first line");
  });

  it("confirms before deleting an older named checkpoint", async () => {
    cvs.delete = vi.fn().mockResolvedValue(undefined);
    cvs.current = { ...cvs.current, revision: 3, content: "current" };
    cvs.versions = [
      cvs.current,
      { ...cvs.current, id: "cv-2", revision: 2, content: "older named version" },
      { ...cvs.current, id: "cv-1", revision: 1, content: "autosave", merged: true },
    ];
    openIssueDoc();
    renderSurface();
    fireEvent.click(await screen.findByRole("button", { name: "History" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete checkpoint 2" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText(/Checkpoint 2 will be removed/)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete checkpoint" }));
    await waitFor(() => expect(cvs.delete).toHaveBeenCalledWith({
      ref: expect.objectContaining({ id: "issue-1", kind: "issue" }),
      revision: 2,
    }));
  });

  it("surfaces a 409 conflict as a reload prompt without clobbering the draft", async () => {
    cvs.record = vi.fn(async () => {
      throw new ApiError("conflict", 409, "Conflict");
    });
    openIssueDoc();
    renderSurface();
    fireEvent.click(await screen.findByText("Edit"));
    await screen.findByTestId("doc-edit-input");
    editDocument("# Edited");
    await saveCheckpoint();
    // A 409 keeps the draft open and prompts the user to reload (fail-closed).
    await screen.findByText(enChat.doc_mode.conflict_title);
    expect(screen.getByTestId("doc-edit-input")).toHaveTextContent("# Edited");
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(screen.getByRole("button", { name: "Save checkpoint" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Save checkpoint" }));
    expect(cvs.record).toHaveBeenCalledTimes(1);
  });

  it("resolves a conflict block and saves the merged result", async () => {
    let attempts = 0;
    cvs.record = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) throw new ApiError("conflict", 409, "Conflict");
      return {
        ...cvs.current,
        revision: 2,
        owner_revision: 2,
        content: "# Local",
      };
    });
    openIssueDoc();
    renderSurface();
    fireEvent.click(await screen.findByText("Edit"));
    editDocument("# Local");
    cvs.current = {
      ...cvs.current,
      revision: 2,
      owner_revision: 2,
      content: "# Remote",
    };
    await saveCheckpoint("Reviewed draft");
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText("Conflict")).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Use my block" }));
    expect(within(dialog).getByRole("button", { name: "Save merged" })).toBeEnabled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Save merged" }));
    await waitFor(() => expect(cvs.record).toHaveBeenCalledTimes(2));
    expect(cvs.record).toHaveBeenLastCalledWith({
      content_type: "text/markdown",
      content: "# Local",
      expected_revision: 2,
      merge: false,
      session_id: "session-1",
      note: "Resolved concurrent edits",
    });
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
  });
});

const warmFile = {
  kind: "workspace_file", id: "opened-file", sessionId: "session-1",
  taskId: "219dc2af-ba55-4b4e-a11f-4b811ed20b46", runtimeId: "09b3675e-d4d9-44cc-992c-1e33f6860d00",
  fileId: "fd125285-978f-4fc0-90ef-428e484f9fd5", directoryId: "c".repeat(64),
  workDir: "/work", relativePath: "src/report.txt",
} as const;

it("restarts an open file's first preview request after an affected file change", async () => {
  const client = newClient();
  authState.user = { id: "reader" };
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof requestReviewPage>>>();
  const page = (text: string) => ({
    path: warmFile.relativePath, file_id: warmFile.fileId,
    content: { encoding: "utf8" as const, text, offset: 0, next_offset: text.length, size: text.length, has_more: false },
  });
  vi.mocked(requestReviewPage).mockImplementationOnce(() => pending.promise).mockResolvedValue(page("Fresh preview"));
  useDocModeStore.getState().openDoc("session-1", warmFile);
  renderSurface(client, "session-1");
  await waitFor(() => expect(requestReviewPage).toHaveBeenCalledOnce());
  const originalSignal = vi.mocked(requestReviewPage).mock.calls[0]?.[1];

  await act(async () => {
    const refresh = refreshWorkspaceDirectoryChanges(client, "ws-1", [{
      runtime_id: warmFile.runtimeId, task_id: warmFile.taskId, path: warmFile.workDir, paths: [warmFile.relativePath],
    }]);
    pending.resolve(page("Old preview"));
    await refresh;
  });
  expect(originalSignal?.aborted).toBe(true);
  expect(await screen.findByText("Fresh preview")).toBeInTheDocument();
  expect(screen.queryByText("Old preview")).not.toBeInTheDocument();
});

it("reuses a registered file preview across chats and refreshes it for changes to that file", async () => {
  const client = newClient();
  const doc = {
    kind: "workspace_file", id: "listed-file", relativePath: "notes.txt", fileId: warmFile.fileId,
    runtimeId: warmFile.runtimeId, projectResourceId: "registered-directory", workDir: "/project",
  } as const;
  authState.user = { id: "reader" };
  let body = "Original project notes";
  vi.mocked(requestReviewPage).mockImplementation(async () => ({
    path: doc.relativePath, file_id: doc.fileId,
    content: { encoding: "utf8", text: body, offset: 0, next_offset: body.length, size: body.length, has_more: false },
  }));
  const open = (sessionId: string) => {
    useDocModeStore.getState().openDoc(sessionId, { ...doc, sessionId });
    return renderSurface(client, sessionId);
  };
  const first = open("session-1");
  expect(await screen.findByText(body)).toBeInTheDocument();
  first.unmount();

  const second = open("session-2");
  expect(await screen.findByText(body)).toBeInTheDocument();
  expect(requestReviewPage).toHaveBeenCalledTimes(1);
  body = "Updated project notes";
  await act(() => refreshWorkspaceDirectoryChanges(client, "ws-1", [{
    runtime_id: doc.runtimeId, project_resource_id: doc.projectResourceId, path: doc.workDir, paths: [doc.relativePath],
  }]));
  expect(await screen.findByText(body)).toBeInTheDocument();
  expect(requestReviewPage).toHaveBeenCalledTimes(2);
  second.unmount();

  const reopened = open("session-1");
  expect(await screen.findByText(body)).toBeInTheDocument();
  expect(requestReviewPage).toHaveBeenCalledTimes(2);
  reopened.unmount();

  authState.user = { id: "different-reader" };
  body = "Preview for a separate account";
  open("session-1");
  expect(await screen.findByText(body)).toBeInTheDocument();
  expect(requestReviewPage).toHaveBeenCalledTimes(3);
  expect(receiveWorkspaceDownload).not.toHaveBeenCalled();
});
const previewPrefix = "Warm bounded preview 😀\n";
const boundedText = previewPrefix + "x".repeat(4096 - new TextEncoder().encode(previewPrefix).length);
const totalSize = 4100;
const warmAuthority = {
  path: warmFile.relativePath, file_id: warmFile.fileId, directory_id: warmFile.directoryId,
  directory_revision: 9, directory: false, size: totalSize, content_revision: FILE_REVISION,
};
const wirePreview = {
  path: warmFile.relativePath, content_revision: FILE_REVISION,
  content: { encoding: "utf8" as const, text: boundedText, offset: 0, next_offset: 4096, size: totalSize, has_more: true },
};

class PreviewChannel extends EventTarget {
  readyState: RTCDataChannelState = "connecting";
  readonly send = vi.fn<(message: string) => void>();
  close() { this.readyState = "closed"; }
  deliver(frame: unknown) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) })); }
}

class PreviewPeer extends EventTarget {
  static peers: PreviewPeer[] = [];
  static holdChannelOpen = false;
  readonly channel = new PreviewChannel();
  readonly iceGatheringState = "complete";
  localDescription?: RTCSessionDescriptionInit;
  constructor() { super(); PreviewPeer.peers.push(this); }
  createDataChannel() { return this.channel; }
  async createOffer(): Promise<RTCSessionDescriptionInit> { return { type: "offer", sdp: "browser offer" }; }
  async setLocalDescription(offer: RTCSessionDescriptionInit) { this.localDescription = offer; }
  async setRemoteDescription() {
    if (!PreviewPeer.holdChannelOpen) this.openChannel();
  }
  openChannel() {
    this.channel.readyState = "open";
    this.channel.dispatchEvent(new Event("open"));
  }
  close() { this.channel.close(); }
}

async function preparePreviewFixture(options: {
  readonly capabilities?: readonly string[];
  readonly connect?: boolean;
  readonly projectResourceId?: string;
  readonly authority?: (init: RequestInit) => Promise<Response>;
  readonly runtimeRead?: (runtime: RuntimeDevice) => Promise<Response>;
} = {}) {
  const { capabilities = ["workspace-review-peer-v1", "workspace-review-preview-v1", "workspace-item-v1"], connect = true,
    authority = () => Promise.resolve(Response.json(warmAuthority)) } = options;
  authState.user = { id: "account" };
  const client = newClient();
  const runtime: RuntimeDevice = {
    id: warmFile.runtimeId, daemon_id: "fixture-runtime", status: "online", owner_id: "account", name: "Fixture runtime",
    workspace_id: "ws-1", runtime_mode: "local", provider: "codex", launch_header: "", device_info: "test-host",
    visibility: "private", last_seen_at: null, created_at: "2026-01-01", updated_at: "2026-01-01", metadata: { capabilities },
  };
  if (!options.runtimeRead) client.setQueryData(runtimeListOptions("ws-1").queryKey, [runtime]);
  const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async (url, init) => {
    if (url.endsWith("/mirror/config")) return Response.json({ ice_servers: [] });
    if (url.endsWith("/workspace-item")) return authority(init);
    if (new URL(url).pathname === "/api/runtimes" && options.runtimeRead) return options.runtimeRead(runtime);
    if (new URL(url).pathname.endsWith("/workspace-peer")) {
      if (JSON.parse(String(init.body)).action === "close") return new Response(null, { status: 204 });
      return Response.json({ sdp: { type: "answer", sdp: "runtime answer" }, session_id: "973dcf54-cde2-4a1b-808c-ebd6220bac85", expires_at: new Date(Date.now() + 60_000).toISOString() });
    }
    return Response.json([]);
  });
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal("RTCPeerConnection", PreviewPeer);
  const transport = new ApiClient("https://api.test");
  transport.setToken("test-credential");
  setApiInstance(transport);
  const itemCalls = () => fetch.mock.calls.filter(([url]) => url.endsWith("/workspace-item"));
  vi.mocked(requestReviewPage).mockImplementation(async (input) => ({
    ...warmAuthority, path: input.relative_path ?? warmFile.relativePath,
    file_id: input.file_id, content_revision: input.snapshot_id,
    content: { ...session.current.content, text: "Protected HTTPS fallback", next_offset: 24, size: 24, has_more: false },
  }));
  const source = options.projectResourceId ? { project_resource_id: options.projectResourceId } : { task_id: warmFile.taskId };
  const scope = { workspaceId: "ws-1", target: { ...source, runtime_id: warmFile.runtimeId, path: warmFile.workDir, scope: "checkout" } } as const;
  if (connect) {
    warmWorkspaceReviewPeer(scope);
    await waitFor(() => expect(PreviewPeer.peers[0]?.channel.readyState).toBe("open"));
  }
  return { client, itemCalls, channel: PreviewPeer.peers[0]?.channel };
}

describe("DocModeSurface explicit warm previews", () => {
  afterEach(() => {
    setApiInstance(new ApiClient("https://api.test"));
    PreviewPeer.peers = [];
    PreviewPeer.holdChannelOpen = false;
    vi.unstubAllGlobals();
  });

  it("opens a warm preview with one identity request during a Strict Mode resubscription", async () => {
    const { client, channel, itemCalls } = await preparePreviewFixture();
    useDocModeStore.getState().openDoc("session-1", warmFile);
    renderSurface(client, "session-1", true);

    await waitFor(() => expect(channel?.send).toHaveBeenCalledOnce());
    act(() => channel?.deliver({ id: 1, result: wirePreview }));
    expect(await screen.findByText(/Warm bounded preview/)).toBeInTheDocument();
    expect(itemCalls()).toHaveLength(1);
    expect(requestReviewPage).not.toHaveBeenCalled();
  });

  it("waits for runtime capabilities before reading a restored document", async () => {
    const releaseRuntimeList = Promise.withResolvers<void>();
    const runtimeRead = vi.fn(async (runtime: RuntimeDevice) => {
      await releaseRuntimeList.promise;
      return Response.json([runtime]);
    });
    const { client, itemCalls } = await preparePreviewFixture({ connect: false, runtimeRead });
    useDocModeStore.getState().openDoc("session-1", warmFile);
    renderSurface(client);
    expect(requestReviewPage).not.toHaveBeenCalled();
    await waitFor(() => expect(runtimeRead).toHaveBeenCalledOnce());
    expect(requestReviewPage).not.toHaveBeenCalled();
    expect(itemCalls()).toHaveLength(0);

    await act(async () => releaseRuntimeList.resolve());
    await waitFor(() => expect(PreviewPeer.peers[0]?.channel.send).toHaveBeenCalledOnce());
    act(() => PreviewPeer.peers[0]?.channel.deliver({ id: 1, result: wirePreview }));
    expect(await screen.findByText(/Warm bounded preview/)).toBeInTheDocument();
    expect(requestReviewPage).not.toHaveBeenCalled();
  });

  it("opens a supported cold preview over the pending channel rather than fetching its body through HTTPS", async () => {
    const { client, itemCalls } = await preparePreviewFixture({ connect: false });
    PreviewPeer.holdChannelOpen = true;
    useDocModeStore.getState().openDoc("session-1", warmFile);
    renderSurface(client);
    await waitFor(() => expect(itemCalls()).toHaveLength(1));
    await waitFor(() => expect(PreviewPeer.peers).toHaveLength(1));
    const peer = PreviewPeer.peers[0];
    if (!peer) throw new Error("Missing preview peer");
    expect(peer.channel.send).not.toHaveBeenCalled();
    expect(requestReviewPage).not.toHaveBeenCalled();
    act(() => peer.openChannel());
    await waitFor(() => expect(peer.channel.send).toHaveBeenCalledOnce());
    act(() => peer.channel.deliver({ id: 1, result: wirePreview }));
    expect(await screen.findByText(/Warm bounded preview/)).toBeInTheDocument();
    expect(requestReviewPage).not.toHaveBeenCalled();
    expect(receiveWorkspaceDownload).not.toHaveBeenCalled();
  });

  it.each(["matching directory", "changed directory", "canceled"] as const)("resolves a binary file only on explicit download (%s)", async (outcome) => {
    const relativePath = "assets/image.bin";
    const projectResourceId = "cc9875e2-fa26-415d-9f7c-f64e55a3d8bc";
    const downloadRuntimeId = "225e32b4-6c38-45dd-8675-a70d0d1c8cca";
    const unresolved = Promise.withResolvers<Response>();
    const { client, itemCalls } = await preparePreviewFixture({
      connect: false, capabilities: [],
      authority: async () => outcome === "canceled" ? unresolved.promise : Response.json({
        ...warmAuthority, path: relativePath, directory_id: outcome === "changed directory" ? "d".repeat(64) : warmFile.directoryId,
      }),
    });
    const runtimesKey = runtimeListOptions("ws-1").queryKey;
    const [runtime] = client.getQueryData(runtimesKey) ?? [];
    if (!runtime) throw new TypeError("Expected the browsing runtime");
    const sender = { ...runtime, id: downloadRuntimeId, metadata: {
      capabilities: ["workspace-transfer-download-v1", "workspace-transfer-download-revision-v1", "workspace-item-v1"],
    } };
    client.setQueryData(runtimesKey, [
      runtime,
      { ...sender, id: "wrong-owner", owner_id: "other" },
      { ...sender, id: "wrong-daemon", daemon_id: "other" },
      { ...sender, id: "unversioned", metadata: { capabilities: ["workspace-transfer-download-v1", "workspace-item-v1"] } },
      sender,
    ]);
    useDocModeStore.getState().openDoc("session-1", {
      ...warmFile, relativePath, projectResourceId, taskId: undefined, fileId: undefined,
    });
    vi.mocked(requestReviewPage).mockRejectedValue(new Error("Binary file has no text preview"));
    const pending = Promise.withResolvers<Blob>();
    vi.mocked(receiveWorkspaceDownload).mockReturnValue(pending.promise);
    renderSurface(client);
    await screen.findByRole("button", { name: enChat.doc_mode.retry });
    expect(itemCalls()).toHaveLength(0);
    expect(receiveWorkspaceDownload).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: enChat.doc_mode.download }));
    await waitFor(() => expect(itemCalls()).toHaveLength(1));
    expect(JSON.parse(String(itemCalls()[0]?.[1].body))).toEqual({
      runtime_id: downloadRuntimeId, project_resource_id: projectResourceId, path: warmFile.workDir, relative_path: relativePath,
    });
    if (outcome === "canceled") {
      fireEvent.click(screen.getByRole("button", { name: enChat.doc_mode.cancel_download }));
      expect(itemCalls()[0]?.[1].signal?.aborted).toBe(true);
      await act(async () => unresolved.resolve(Response.json({ ...warmAuthority, path: relativePath })));
      expect(receiveWorkspaceDownload).not.toHaveBeenCalled();
    } else if (outcome === "changed directory") {
      await screen.findByRole("button", { name: enChat.doc_mode.download });
      expect(receiveWorkspaceDownload).not.toHaveBeenCalled();
    } else {
      await waitFor(() => expect(receiveWorkspaceDownload).toHaveBeenCalledExactlyOnceWith("ws-1", {
        runtime_id: downloadRuntimeId, project_resource_id: projectResourceId, path: warmFile.workDir,
        file_id: warmFile.fileId, snapshot_id: FILE_REVISION,
      }, expect.any(AbortSignal)));
      fireEvent.click(screen.getByRole("button", { name: enChat.doc_mode.cancel_download }));
      await act(async () => pending.resolve(new Blob()));
    }
  });

  it("reuses the preview body after reauthorizing a shallow registered file in another chat", async () => {
    const projectResourceId = "cc9875e2-fa26-415d-9f7c-f64e55a3d8bc";
    let revision = FILE_REVISION;
    const { client, channel, itemCalls } = await preparePreviewFixture({
      projectResourceId, authority: async () => Response.json({ ...warmAuthority, content_revision: revision }),
    });
    const open = (sessionId: string) => {
      useDocModeStore.getState().openDoc(sessionId, { ...warmFile, projectResourceId, sessionId, taskId: undefined, fileId: undefined });
      return renderSurface(client, sessionId);
    };
    const first = open("session-1");
    await waitFor(() => expect(channel?.send).toHaveBeenCalledOnce());
    act(() => channel?.deliver({ id: 1, result: wirePreview }));
    expect(await screen.findByText(/Warm bounded preview/)).toBeInTheDocument();
    first.unmount();

    const second = open("session-2");
    await waitFor(() => expect(itemCalls()).toHaveLength(2));
    expect(await screen.findByText(/Warm bounded preview/)).toBeInTheDocument();
    expect(channel?.send).toHaveBeenCalledTimes(1);
    second.unmount();

    revision = "c".repeat(64);
    open("session-3");
    await waitFor(() => expect(channel?.send).toHaveBeenCalledTimes(2));
    expect(screen.queryByText(/Warm bounded preview/)).not.toBeInTheDocument();
    const changed = `Revised file body${"x".repeat(4096 - "Revised file body".length)}`;
    act(() => channel?.deliver({ id: 2, result: {
      ...wirePreview, content_revision: revision, content: { ...wirePreview.content, text: changed },
    } }));
    expect(await screen.findByText(/Revised file body/)).toBeInTheDocument();
    expect(itemCalls()).toHaveLength(3);
    expect(requestReviewPage).not.toHaveBeenCalled();
    expect(receiveWorkspaceDownload).not.toHaveBeenCalled();
  });

  it("authorizes a selected file once and reads the bounded preview through owning-runtime IPC", async () => {
    const { client, itemCalls } = await preparePreviewFixture({ connect: false });
    const localRead = vi.fn().mockResolvedValue(wirePreview);
    vi.stubGlobal("daemonAPI", {
      getStatus: async () => ({ state: "running", daemonId: "fixture-runtime" }),
      readLocalReviewPage: localRead,
    });
    useDocModeStore.getState().openDoc("session-1", warmFile);
    renderSurface(client);
    expect(await screen.findByText(/Warm bounded preview/)).toBeInTheDocument();
    expect(itemCalls()).toHaveLength(1);
    expect(localRead).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      workspace_id: "ws-1", task_id: warmFile.taskId, runtime_id: warmFile.runtimeId, path: warmFile.workDir,
      relative_path: warmFile.relativePath, action: "file_content", scope: "run", limit: 4096, snapshot_id: FILE_REVISION,
    }), expect.any(String));
    expect(PreviewPeer.peers).toHaveLength(0);
    expect(requestReviewPage).not.toHaveBeenCalled();
  });

  it("pins an explicit download to the displayed revision without another file lookup", async () => {
    const { client, itemCalls, channel } = await preparePreviewFixture();
    useDocModeStore.getState().openDoc("session-1", warmFile);
    const pending = Promise.withResolvers<Blob>();
    vi.mocked(receiveWorkspaceDownload).mockReturnValue(pending.promise);
    renderSurface(client);
    await waitFor(() => expect(channel?.send).toHaveBeenCalledOnce());
    act(() => channel?.deliver({ id: 1, result: wirePreview }));
    expect(await screen.findByText(/Warm bounded preview/)).toBeInTheDocument();
    expect(receiveWorkspaceDownload).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: enChat.doc_mode.download }));
    expect(receiveWorkspaceDownload).toHaveBeenCalledExactlyOnceWith("ws-1", {
      runtime_id: warmFile.runtimeId, task_id: warmFile.taskId, file_id: warmFile.fileId,
      path: warmFile.workDir, snapshot_id: FILE_REVISION,
    }, expect.any(AbortSignal));
    expect(itemCalls()).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: enChat.doc_mode.cancel_download }));
    await act(async () => pending.resolve(new Blob()));
  });

  it("opens a search match inside the warm preview without reading the HTTPS body", async () => {
    const { client, channel, itemCalls } = await preparePreviewFixture();
    useDocModeStore.getState().openDoc("session-1", warmFile, { offset: 5, text: "bounded", line: 1 });
    renderSurface(client);
    await waitFor(() => expect(channel?.send).toHaveBeenCalledOnce());
    act(() => channel?.deliver({ id: 1, result: wirePreview }));
    expect(await screen.findByText("bounded", { selector: "mark" })).toBeInTheDocument();
    expect(itemCalls()).toHaveLength(1);
    expect(requestReviewPage).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    await waitFor(() => expect(screen.queryByText("bounded", { selector: "mark" })).not.toBeInTheDocument());
    expect(screen.getByText(/Warm bounded preview/)).toBeInTheDocument();
    expect(channel?.send).toHaveBeenCalledOnce();
    expect(requestReviewPage).not.toHaveBeenCalled();
  });

  it("loads a deeper search match after the same file's warm prefix was cached", async () => {
    const { client, channel, itemCalls } = await preparePreviewFixture();
    useDocModeStore.getState().openDoc("session-1", warmFile);
    renderSurface(client);
    await waitFor(() => expect(channel?.send).toHaveBeenCalledOnce());
    act(() => channel?.deliver({ id: 1, result: wirePreview }));
    expect(await screen.findByText(/Warm bounded preview/)).toBeInTheDocument();

    const offset = 5_000;
    const text = "deep match";
    const body = "x".repeat(offset) + text;
    vi.mocked(requestReviewPage).mockResolvedValueOnce({
      ...warmAuthority,
      content: { ...wirePreview.content, text: body, size: body.length, next_offset: body.length, has_more: false },
    });
    act(() => useDocModeStore.getState().openDoc("session-1", warmFile, { offset, text, line: 1 }));
    expect(await screen.findByText(text, { selector: "mark" })).toBeInTheDocument();
    expect(requestReviewPage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      action: "file_content", file_id: warmFile.fileId, offset: 0, limit: 65536,
    }), expect.any(AbortSignal));
    expect(channel?.send).toHaveBeenCalledOnce();
    expect(itemCalls()).toHaveLength(1);
  });

  it("pins the compatibility read when UTF-8 fills the warm page before the search match", async () => {
    const prefix = "界".repeat(1_365) + "a";
    const offset = 1_500;
    const text = "after prefix";
    const body = prefix + "x".repeat(offset - prefix.length) + text;
    const size = new TextEncoder().encode(body).length;
    const { client, channel } = await preparePreviewFixture({
      authority: async () => Response.json({ ...warmAuthority, size }),
    });
    vi.mocked(requestReviewPage).mockResolvedValueOnce({
      ...warmAuthority,
      content: { ...wirePreview.content, text: body, size, next_offset: size, has_more: false },
    });
    useDocModeStore.getState().openDoc("session-1", warmFile, { offset, text, line: 1 });
    renderSurface(client);
    await waitFor(() => expect(channel?.send).toHaveBeenCalledOnce());
    act(() => channel?.deliver({
      id: 1, result: { ...wirePreview, content: { ...wirePreview.content, text: prefix, size } },
    }));
    expect(await screen.findByText(text, { selector: "mark" })).toBeInTheDocument();
    expect(requestReviewPage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      action: "file_content", file_id: warmFile.fileId, snapshot_id: FILE_REVISION,
    }), expect.any(AbortSignal));
  });

  it("reads through a multibyte search match over the same peer without a full download", async () => {
    const prefix = "界".repeat(1_365);
    const offset = 4_500;
    const text = "deep match";
    const remainder = "🙂" + "x".repeat(offset - prefix.length - 2) + text;
    const bytes = new TextEncoder();
    const nextOffset = bytes.encode(prefix).length;
    const size = nextOffset + 4096 + 500;
    const { client, channel, itemCalls } = await preparePreviewFixture({
      capabilities: ["workspace-review-peer-v1", "workspace-review-preview-v1", "workspace-review-preview-ranges-v1", "workspace-item-v1"],
      authority: async () => Response.json({ ...warmAuthority, size }),
    });
    useDocModeStore.getState().openDoc("session-1", warmFile, { offset, text, line: 1 });
    renderSurface(client);
    await waitFor(() => expect(channel?.send).toHaveBeenCalledTimes(1));
    act(() => channel?.deliver({ id: 1, result: {
      ...wirePreview, content: { ...wirePreview.content, text: prefix, next_offset: nextOffset, size },
    } }));
    await waitFor(() => expect(channel?.send).toHaveBeenCalledTimes(2));
    expect(JSON.parse(channel?.send.mock.lastCall?.[0] ?? "{}")).toEqual({
      id: 2, op: "file.preview", path: warmFile.relativePath, limit: 4096, content_revision: FILE_REVISION, preview_offset: nextOffset,
    });
    const page = remainder + "z".repeat(4096 - bytes.encode(remainder).length);
    act(() => channel?.deliver({ id: 2, result: { ...wirePreview, content: {
      ...wirePreview.content, text: page, offset: nextOffset, next_offset: nextOffset + 4096, size,
    } } }));
    expect(await screen.findByText(text, { selector: "mark" })).toBeInTheDocument();
    expect(itemCalls()).toHaveLength(1);
    expect(channel?.send).toHaveBeenCalledTimes(2);
    expect(requestReviewPage).not.toHaveBeenCalled();
    expect(receiveWorkspaceDownload).not.toHaveBeenCalled();
  });

  it("reads no bodies until selection, then shows one revision-pinned 4 KiB preview and keeps explicit full ranges", async () => {
    const { client, itemCalls, channel } = await preparePreviewFixture();
    renderSurface(client);
    expect(itemCalls()).toEqual([]);
    expect(channel?.send).not.toHaveBeenCalled();
    expect(requestReviewPage).not.toHaveBeenCalled();
    act(() => useDocModeStore.getState().openDoc("session-1", warmFile));
    await waitFor(() => expect(channel?.send).toHaveBeenCalledOnce());
    expect(itemCalls()).toHaveLength(1);
    expect(JSON.parse(String(itemCalls()[0]?.[1].body))).toEqual({
      task_id: warmFile.taskId, runtime_id: warmFile.runtimeId, path: warmFile.workDir, relative_path: warmFile.relativePath,
    });
    expect(JSON.parse(channel?.send.mock.lastCall?.[0] ?? "{}")).toEqual({
      id: 1, op: "file.preview", path: warmFile.relativePath, limit: 4096, content_revision: FILE_REVISION,
    });
    act(() => channel?.deliver({ id: 1, result: wirePreview }));
    const full = await screen.findByRole("button", { name: "Load full content" });
    expect(screen.getByText(/Warm bounded preview/)).toBeInTheDocument();
    expect(requestReviewPage).not.toHaveBeenCalled();
    vi.mocked(requestReviewPage).mockResolvedValueOnce({
      ...warmAuthority, content: { encoding: "utf8", text: "tail", offset: 4096, next_offset: totalSize, size: totalSize, has_more: false },
    });
    fireEvent.click(full);
    expect(await screen.findByText(/x+tail/)).toBeInTheDocument();
    expect(requestReviewPage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      action: "file_content", offset: 4096, snapshot_id: FILE_REVISION, file_id: warmFile.fileId,
    }), expect.any(AbortSignal));
  });

  it("opens a deep search result from one pinned 4 KiB window", async () => {
    const byteOffset = 16000;
    const size = byteOffset + 4096;
    const { client, channel, itemCalls } = await preparePreviewFixture({
      authority: async () => Response.json({ ...warmAuthority, size }),
    });
    useDocModeStore.getState().openDoc("session-1", warmFile, {
      offset: 15998, line: 2, text: "deep match",
      window: { revision: FILE_REVISION, byteOffset, matchOffset: 0, column: 1 },
    });
    renderSurface(client);
    await waitFor(() => expect(channel?.send).toHaveBeenCalledOnce());
    expect(JSON.parse(channel?.send.mock.lastCall?.[0] ?? "{}")).toEqual({
      id: 1, op: "file.preview", path: warmFile.relativePath, limit: 4096, content_revision: FILE_REVISION, preview_offset: byteOffset,
    });
    act(() => channel?.deliver({ id: 1, result: { ...wirePreview, content: {
      ...wirePreview.content, text: "deep match".padEnd(4096, "x"), size, offset: byteOffset, next_offset: size, has_more: false,
    } } }));
    expect(await screen.findByText("deep match", { selector: "mark" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Edit" })).not.toBeInTheDocument();
    expect(itemCalls()).toHaveLength(1);
    expect(requestReviewPage).not.toHaveBeenCalled();
    expect(receiveWorkspaceDownload).not.toHaveBeenCalled();
  });

  it("does not read replacement bytes when a clicked search result is stale", async () => {
    const { client, channel, itemCalls } = await preparePreviewFixture();
    useDocModeStore.getState().openDoc("session-1", warmFile, {
      offset: 100, line: 2, text: "old match",
      window: { revision: "b".repeat(64), byteOffset: 100, matchOffset: 0, column: 1 },
    });
    renderSurface(client);
    expect(await screen.findByRole("alert")).toHaveTextContent(enChat.doc_file_list.search_failed);
    expect(itemCalls()).toHaveLength(1);
    expect(channel?.send).not.toHaveBeenCalled();
    expect(requestReviewPage).not.toHaveBeenCalled();
    expect(await screen.findByRole("button", { name: "Preview" })).toBeInTheDocument();
  });

  it.each([
    ["returned revision", { ...wirePreview, content_revision: "b".repeat(64) }],
    ["returned path", { ...wirePreview, path: "other/report.txt" }],
    ["UTF-8 byte count", { ...wirePreview, content: { ...wirePreview.content, text: "用".repeat(4096) } }],
    ["unsupported binary", null],
  ] as const)("keeps the protected fallback after an invalid %s", async (_reason, result) => {
    const { client, channel, itemCalls } = await preparePreviewFixture();
    useDocModeStore.getState().openDoc("session-1", warmFile);
    renderSurface(client);
    await waitFor(() => expect(channel?.send).toHaveBeenCalledOnce());
    act(() => channel?.deliver(result ? { id: 1, result } : { id: 1, error: "failed" }));
    expect(await screen.findByText("Protected HTTPS fallback")).toBeInTheDocument();
    expect(screen.queryByText(/Warm bounded preview/)).not.toBeInTheDocument();
    expect(itemCalls()).toHaveLength(1);
    expect(requestReviewPage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      action: "file_content", offset: 0, limit: 65536, file_id: warmFile.fileId, snapshot_id: FILE_REVISION,
    }), expect.any(AbortSignal));
  });

  it("leaves a revision conflict for explicit retry without authorizing a second preview", async () => {
    const { client, channel, itemCalls } = await preparePreviewFixture();
    client.setDefaultOptions({ queries: { retry: 1, retryDelay: 0 } });
    vi.mocked(requestReviewPage).mockRejectedValueOnce(new Error("Workspace file revision mismatch"));
    useDocModeStore.getState().openDoc("session-1", warmFile);
    renderSurface(client);
    await waitFor(() => expect(channel?.send).toHaveBeenCalledOnce());
    act(() => channel?.deliver({ id: 1, error: "failed" }));

    expect(await screen.findByRole("button", { name: enChat.doc_mode.retry })).toBeInTheDocument();
    expect(itemCalls()).toHaveLength(1);
    expect(requestReviewPage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      file_id: warmFile.fileId, snapshot_id: FILE_REVISION,
    }), expect.any(AbortSignal));
    expect(screen.queryByText("Protected HTTPS fallback")).not.toBeInTheDocument();
  });

  it("does not relay a preview whose version was rejected by the peer", async () => {
    const { client, channel, itemCalls } = await preparePreviewFixture();
    useDocModeStore.getState().openDoc("session-1", warmFile);
    renderSurface(client);
    await waitFor(() => expect(channel?.send).toHaveBeenCalledOnce());
    act(() => channel?.deliver({ id: 1, result: { file_changed: true } }));

    expect(await screen.findByRole("button", { name: enChat.doc_mode.retry })).toBeInTheDocument();
    expect(itemCalls()).toHaveLength(1);
    expect(requestReviewPage).not.toHaveBeenCalled();
  });

  it.each([
    ["file ID", warmFile, { ...warmAuthority, file_id: "973dcf54-cde2-4a1b-808c-ebd6220bac85" }],
    ["directory ID", { ...warmFile, fileId: undefined }, { ...warmAuthority, directory_id: "d".repeat(64) }],
    ["entry type", warmFile, { ...warmAuthority, directory: true, size: undefined, content_revision: undefined }],
  ] as const)("does not read a body when authority disagrees on the selected %s", async (_reason, selection, authority) => {
    const { client, channel, itemCalls } = await preparePreviewFixture({ authority: () => Promise.resolve(Response.json(authority)) });
    useDocModeStore.getState().openDoc("session-1", selection);
    renderSurface(client);
    expect(await screen.findByRole("button", { name: enChat.doc_mode.retry })).toBeInTheDocument();
    expect(screen.queryByText("Protected HTTPS fallback")).not.toBeInTheDocument();
    expect(itemCalls()).toHaveLength(1);
    expect(channel?.send).not.toHaveBeenCalled();
    expect(requestReviewPage).not.toHaveBeenCalled();
  });

  it("pins HTTPS to the authorized file ID when the runtime omits its content revision", async () => {
    const { client, channel, itemCalls } = await preparePreviewFixture({
      authority: async () => Response.json({ ...warmAuthority, content_revision: undefined }),
    });
    useDocModeStore.getState().openDoc("session-1", { ...warmFile, fileId: undefined });
    renderSurface(client);
    expect(await screen.findByText("Protected HTTPS fallback")).toBeInTheDocument();
    expect(itemCalls()).toHaveLength(1);
    expect(channel?.send).not.toHaveBeenCalled();
    expect(requestReviewPage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      action: "file_content", offset: 0, limit: 65536, file_id: warmFile.fileId, snapshot_id: undefined,
    }), expect.any(AbortSignal));
  });

  it.each([
    ["cold connection with an older runtime", { connect: false, capabilities: ["workspace-review-peer-v1", "workspace-item-v1"] }],
    ["warm connection with an older runtime", { capabilities: ["workspace-review-peer-v1", "workspace-item-v1"] }],
  ] as const)("uses HTTPS directly on a %s without an item lookup", async (_reason, options) => {
    const { client, itemCalls, channel } = await preparePreviewFixture(options);
    useDocModeStore.getState().openDoc("session-1", warmFile);
    renderSurface(client);
    expect(await screen.findByText("Protected HTTPS fallback")).toBeInTheDocument();
    expect(itemCalls()).toEqual([]);
    if (channel) expect(channel.send).not.toHaveBeenCalled();
    else expect(PreviewPeer.peers).toHaveLength(0);
    expect(requestReviewPage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ action: "file_content", offset: 0, limit: 65536 }), expect.any(AbortSignal));
  });

  it("aborts the selected identity request on deselection and discards a late identity", async () => {
    const response = Promise.withResolvers<Response>();
    const { client, channel, itemCalls } = await preparePreviewFixture({ authority: () => response.promise });
    useDocModeStore.getState().openDoc("session-1", warmFile);
    renderSurface(client);
    await waitFor(() => expect(itemCalls()).toHaveLength(1));
    const signal = itemCalls()[0]?.[1].signal;
    act(() => useDocModeStore.getState().selectChat("session-1"));
    expect(signal?.aborted).toBe(true);
    await act(async () => response.resolve(Response.json(warmAuthority)));
    expect(channel?.send).not.toHaveBeenCalled();
    expect(requestReviewPage).not.toHaveBeenCalled();
  });

  it("discards an in-flight preview on deselection without closing the channel or replaying the read", async () => {
    const { client, channel } = await preparePreviewFixture();
    useDocModeStore.getState().openDoc("session-1", warmFile);
    renderSurface(client);
    await waitFor(() => expect(channel?.send).toHaveBeenCalledOnce());
    act(() => useDocModeStore.getState().selectChat("session-1"));
    await act(async () => channel?.deliver({ id: 1, result: wirePreview }));
    expect(channel?.readyState).toBe("open");
    expect(screen.queryByText(/Warm bounded preview/)).not.toBeInTheDocument();
    expect(requestReviewPage).not.toHaveBeenCalled();
  });

  it("aborts the HTTPS preview after an unavailable peer response and ignores its late result", async () => {
    const { client, channel } = await preparePreviewFixture();
    const response = Promise.withResolvers<Awaited<ReturnType<typeof requestReviewPage>>>();
    vi.mocked(requestReviewPage).mockReturnValueOnce(response.promise);
    useDocModeStore.getState().openDoc("session-1", warmFile);
    renderSurface(client);
    await waitFor(() => expect(channel?.send).toHaveBeenCalledOnce());
    act(() => channel?.deliver({ id: 1, error: "failed" }));
    await waitFor(() => expect(requestReviewPage).toHaveBeenCalledOnce());
    const signal = vi.mocked(requestReviewPage).mock.lastCall?.[1];
    act(() => useDocModeStore.getState().selectChat("session-1"));
    expect(signal?.aborted).toBe(true);
    await act(async () => response.resolve({ ...warmAuthority, content: { ...wirePreview.content, text: "Late protected preview" } }));
    expect(screen.queryByText("Late protected preview")).not.toBeInTheDocument();
  });

  const directDownloadCapabilities = ["workspace-review-peer-v1", "workspace-review-preview-v1", "workspace-item-v1", "workspace-transfer-download-v1"] as const;

  async function openDirectDownloadPreview(fixture: Awaited<ReturnType<typeof preparePreviewFixture>>, preview = wirePreview) {
    const { client, channel } = fixture;
    useDocModeStore.getState().openDoc("session-1", warmFile);
    renderSurface(client);
    await waitFor(() => expect(channel?.send).toHaveBeenCalledOnce());
    act(() => channel?.deliver({ id: 1, result: preview }));
    return screen.findByRole("button", { name: "Load full content" });
  }

  it("loads full registered text from a compatible sender without changing the preview runtime", async () => {
    const projectResourceId = "cc9875e2-fa26-415d-9f7c-f64e55a3d8bc";
    const senderId = "225e32b4-6c38-45dd-8675-a70d0d1c8cca";
    const { client, channel, itemCalls } = await preparePreviewFixture({ projectResourceId });
    const runtimesKey = runtimeListOptions("ws-1").queryKey;
    const [runtime] = client.getQueryData(runtimesKey) ?? [];
    if (!runtime) throw new TypeError("Expected the browsing runtime");
    client.setQueryData(runtimesKey, [runtime, {
      ...runtime, id: senderId, metadata: {
        capabilities: ["workspace-transfer-download-v1", "workspace-transfer-download-revision-v1"],
      },
    }]);
    useDocModeStore.getState().openDoc("session-1", { ...warmFile, projectResourceId, taskId: undefined });
    vi.mocked(receiveWorkspaceDownload).mockResolvedValueOnce(await new Response(`${boundedText}tail`).blob());
    renderSurface(client);
    await waitFor(() => expect(channel?.send).toHaveBeenCalledOnce());
    act(() => channel?.deliver({ id: 1, result: wirePreview }));
    const full = await screen.findByRole("button", { name: "Load full content" });
    expect(JSON.parse(String(itemCalls()[0]?.[1].body))).toMatchObject({ runtime_id: warmFile.runtimeId });
    expect(receiveWorkspaceDownload).not.toHaveBeenCalled();

    fireEvent.click(full);
    expect(await screen.findByText(/x+tail/)).toBeInTheDocument();
    expect(receiveWorkspaceDownload).toHaveBeenCalledExactlyOnceWith("ws-1", {
      runtime_id: senderId, project_resource_id: projectResourceId, path: warmFile.workDir,
      file_id: warmFile.fileId, snapshot_id: FILE_REVISION,
    }, expect.any(AbortSignal));
    expect(requestReviewPage).not.toHaveBeenCalled();
  });

  it("downloads complete text only on explicit request and preserves BOM and CRLF for editing", async () => {
    const lead = "\uFEFFWarm preview\r\n";
    const encoder = new TextEncoder();
    const prefix = lead + "x".repeat(4096 - encoder.encode(lead).length);
    const original = `${prefix}\r\nComplete from peer\r\n`;
    const bytes = encoder.encode(original);
    const fixture = await preparePreviewFixture({ capabilities: directDownloadCapabilities,
      authority: () => Promise.resolve(Response.json({ ...warmAuthority, size: bytes.length })) });
    vi.mocked(receiveWorkspaceDownload).mockResolvedValueOnce(await new Response(bytes).blob());
    const full = await openDirectDownloadPreview(fixture, { ...wirePreview, content: { ...wirePreview.content, text: prefix, size: bytes.length } });
    expect(receiveWorkspaceDownload).not.toHaveBeenCalled();
    expect(requestReviewPage).not.toHaveBeenCalled();

    fireEvent.click(full);
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    expect((await screen.findByTestId("doc-edit-input")).textContent).toBe(original);
    expect(receiveWorkspaceDownload).toHaveBeenCalledExactlyOnceWith("ws-1", {
      runtime_id: warmFile.runtimeId, task_id: warmFile.taskId, path: warmFile.workDir,
      file_id: warmFile.fileId, snapshot_id: FILE_REVISION,
    }, expect.any(AbortSignal));
    expect(requestReviewPage).not.toHaveBeenCalled();
  });

  it("keeps the preview after a network failure and retries through the peer without a relay", async () => {
    const fixture = await preparePreviewFixture({ capabilities: directDownloadCapabilities });
    const full = await openDirectDownloadPreview(fixture);
    vi.mocked(receiveWorkspaceDownload)
      .mockRejectedValueOnce(new TypeError("Network failed"))
      .mockResolvedValueOnce(await new Response(`${boundedText}tail`).blob());
    fireEvent.click(full);
    expect(await screen.findByRole("alert")).toHaveTextContent(enChat.doc_mode.load_full_failed);
    expect(screen.getByText(/Warm bounded preview/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Edit" })).not.toBeInTheDocument();
    expect(requestReviewPage).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Load full content" }));
    expect(await screen.findByText(/x+tail/)).toBeInTheDocument();
    expect(receiveWorkspaceDownload).toHaveBeenCalledTimes(2);
    expect(fixture.itemCalls()).toHaveLength(1);
    expect(requestReviewPage).not.toHaveBeenCalled();
  });

  it.each([
    ["size", () => new Response(boundedText).blob()],
    ["preview prefix", () => new Response("a".repeat(totalSize)).blob()],
    ["UTF-8", () => {
      const bytes = new TextEncoder().encode(`${boundedText}tail`);
      bytes[bytes.length - 1] = 0xff;
      return new Response(bytes).blob();
    }],
  ] as const)("rejects a peer payload when its %s disagrees with the preview", async (_kind, blob) => {
    const fixture = await preparePreviewFixture({ capabilities: directDownloadCapabilities });
    vi.mocked(receiveWorkspaceDownload).mockResolvedValueOnce(await blob());
    fireEvent.click(await openDirectDownloadPreview(fixture));
    expect(await screen.findByRole("alert")).toHaveTextContent(enChat.doc_mode.load_full_failed);
    expect(screen.getByText(/Warm bounded preview/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Edit" })).not.toBeInTheDocument();
    expect(requestReviewPage).not.toHaveBeenCalled();
  });

  it("stops an over-limit full-text load before negotiating binary transfer", async () => {
    const size = 64 * 1024 * 1024 + 1;
    const fixture = await preparePreviewFixture({ capabilities: directDownloadCapabilities,
      authority: () => Promise.resolve(Response.json({ ...warmAuthority, size })) });
    fireEvent.click(await openDirectDownloadPreview(fixture, { ...wirePreview, content: { ...wirePreview.content, size } }));
    expect(await screen.findByRole("alert")).toHaveTextContent(enChat.doc_mode.load_full_failed);
    expect(screen.getByText(/Warm bounded preview/)).toBeInTheDocument();
    expect(receiveWorkspaceDownload).not.toHaveBeenCalled();
    expect(requestReviewPage).not.toHaveBeenCalled();
  });

  it("cancels a peer full transfer when the active preview revision changes", async () => {
    let revision = FILE_REVISION;
    const fixture = await preparePreviewFixture({ capabilities: directDownloadCapabilities,
      authority: () => Promise.resolve(Response.json({ ...warmAuthority, content_revision: revision })) });
    const transfer = Promise.withResolvers<Blob>();
    vi.mocked(receiveWorkspaceDownload).mockReturnValueOnce(transfer.promise);
    fireEvent.click(await openDirectDownloadPreview(fixture));
    await waitFor(() => expect(receiveWorkspaceDownload).toHaveBeenCalledOnce());
    const transferSignal = vi.mocked(receiveWorkspaceDownload).mock.lastCall?.[2];

    revision = "d".repeat(64);
    void fixture.client.invalidateQueries({ queryKey: ["chat-workspace-file-content"] });
    await waitFor(() => expect(fixture.channel?.send).toHaveBeenCalledTimes(2));
    const newText = `Revision changed${"y".repeat(4096 - "Revision changed".length)}`;
    act(() => fixture.channel?.deliver({ id: 2, result: {
      ...wirePreview, content_revision: revision, content: { ...wirePreview.content, text: newText },
    } }));
    expect(await screen.findByText(/Revision changed/)).toBeInTheDocument();
    expect(transferSignal?.aborted).toBe(true);
    await act(async () => transfer.resolve(await new Response(`${boundedText}tail`).blob()));
    expect(screen.queryByText(/x+tail/)).not.toBeInTheDocument();
    expect(requestReviewPage).not.toHaveBeenCalled();
  });

  it("discards a verified blob if the account changes before its text is decoded", async () => {
    const fixture = await preparePreviewFixture({ capabilities: directDownloadCapabilities });
    const bytes = new TextEncoder().encode(`${boundedText}tail`);
    const blob = await new Response(bytes).blob();
    const decode = Promise.withResolvers<ArrayBuffer>();
    const arrayBuffer = vi.spyOn(blob, "arrayBuffer").mockReturnValue(decode.promise);
    vi.mocked(receiveWorkspaceDownload).mockResolvedValueOnce(blob);
    fireEvent.click(await openDirectDownloadPreview(fixture));
    await waitFor(() => expect(arrayBuffer).toHaveBeenCalledOnce());
    authState.user = { id: "new-account" };
    await act(async () => decode.resolve(bytes.buffer));
    expect(screen.queryByText(/x+tail/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Edit" })).not.toBeInTheDocument();
  });
});
