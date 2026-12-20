// @vitest-environment node
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/data/api";
import {
  chatTaskSource,
  chatWorktrees,
  chatDirectorySource,
  selectableChatProjects,
  type ChatFilesScope,
} from "@/data/chat-files";
import { directoryEntriesOptions } from "./project-directory";
import { checkoutBranchesOptions, checkoutHistoryOptions } from "./checkout-git";
import { projectDirectoryReviewRequest } from "@/data/project-directory";
import { chatFilesOptions } from "./chat-files";

vi.hoisted(() => {
  process.env.EXPO_PUBLIC_API_URL = "https://api.example.test";
});
vi.mock("@/data/workspace-store", () => ({ getCurrentSlug: () => "unrelated-workspace" }));

const projectId = "project-1";
const scope = {
  workspaceId: "workspace-1",
  workspaceSlug: "auth-workspace",
  userId: "owner-1",
  sessionId: "session-1",
  projectId,
} as const satisfies ChatFilesScope;
const directory = {
  project_resource_id: "resource-1",
  runtime_id: "runtime-1",
  daemon_id: "daemon-1",
  path: "/sample/root",
};
const projection = {
  workspace_id: scope.workspaceId,
  selected_project_id: projectId,
  projects: [{ id: projectId, workspace_id: scope.workspaceId, title: "Project one", selectable: true }],
  directories: [directory],
};

describe("native authenticated chat files", () => {
  const client = new QueryClient();
  beforeEach(() => api.setToken("mock-human-token"));
  afterEach(() => {
    client.clear();
    api.setToken(null);
    vi.unstubAllGlobals();
  });

  it("distinguishes chat worktrees from related tasks and never substitutes a resource id", () => {
    const run = {
      id: "run-a",
      work_dir: "/checkout/a",
      runtime_id: "r",
      project_id: projectId,
      created_at: "now",
    };
    const files = {
      ...projection,
      attachments: [],
      repos: [],
      tasks: [run],
      project_tasks: [
        run,
        { ...run, id: "run-b", work_dir: "/checkout/b" },
        { ...run, id: "other", work_dir: "/checkout/c", project_id: "other" },
      ],
    };
    expect(chatWorktrees(scope, files).map((row) => row.scope)).toEqual(["current_chat", "project_task"]);
    expect(chatTaskSource(scope, files, "other")).toBeUndefined();
    expect(chatTaskSource(scope, { ...files, selection_required: true }, "run-b")).toBeUndefined();
    const source = chatTaskSource(scope, files, "run-b");
    expect(source).toMatchObject({ taskId: "run-b", runtimeId: "r", rootPath: "/checkout/b" });
    const request = projectDirectoryReviewRequest(source!, {
      action: "workspace_files",
      relativePath: "",
      offset: 0,
    });
    expect(request).toMatchObject({ task_id: "run-b", scope: "run", path: "/checkout/b" });
    expect(request.project_resource_id).toBeUndefined();
  });

  it("opens the projected directory and reads Git actions separately on demand", async () => {
    const postBodies: unknown[] = [];
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      if (init.method !== "POST") {
        expect(new URL(url).pathname).toBe("/api/chat/sessions/session-1/files");
        expect(Object.fromEntries(new URL(url).searchParams)).toEqual({
          include_attachments: "true",
          selected_project_id: projectId,
        });
        const headers = new Headers(init.headers);
        expect(headers.get("Authorization")).toBe("Bearer mock-human-token");
        expect(headers.get("X-Workspace-Slug")).toBe(scope.workspaceSlug);
        return Response.json(projection);
      }
      expect(new URL(url).pathname).toBe("/api/local-reviews/execute");
      const command = JSON.parse(String(init.body));
      postBodies.push(command);
      if (command.action === "workspace_files")
        return Response.json({
          page: {
            path: directory.path,
            recursive: false,
            entries: [{ path: "readme.md", directory: false, size: 10 }],
            next_offset: 1,
            has_more: false,
          },
        });
      if (command.action === "git_history")
        return Response.json({
          page: {
            commits: [{ sha: "abcde1234", subject: "Add guide" }],
            next_offset: 1,
            has_more: false,
          },
        });
      if (command.action === "branches") return Response.json({ branches: ["main", "feature/tabs"] });
      return Response.json({ error: "unexpected action" }, { status: 400 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const files = await client.fetchQuery(chatFilesOptions(scope));
    if (!files) throw new TypeError("Expected a valid files projection");
    const source = chatDirectorySource(scope, files, directory.project_resource_id);
    if (!source) throw new TypeError("Expected a directory bound to the session's selected project");
    expect(postBodies).toEqual([]);

    const listing = await client.fetchInfiniteQuery(directoryEntriesOptions(source, ""));
    expect(listing.pages[0]?.entries).toEqual([{ path: "readme.md", directory: false, size: 10 }]);
    expect(postBodies).toEqual([
      expect.objectContaining({
        action: "workspace_files",
        scope: "directory",
        recursive: false,
        offset: 0,
        limit: 100,
        project_resource_id: directory.project_resource_id,
        runtime_id: directory.runtime_id,
        path: directory.path,
      }),
    ]);

    const history = await client.fetchInfiniteQuery(checkoutHistoryOptions(source));
    expect(history.pages[0]?.commits).toEqual([{ sha: "abcde1234", subject: "Add guide" }]);
    expect(postBodies).toHaveLength(2);

    await expect(client.fetchQuery(checkoutBranchesOptions(source))).resolves.toEqual([
      "main",
      "feature/tabs",
    ]);
    expect(postBodies.slice(1)).toEqual(
      ["git_history", "branches"].map((action) =>
        expect.objectContaining({
          action,
          scope: "checkout",
          offset: 0,
          limit: 50,
          project_resource_id: directory.project_resource_id,
          runtime_id: directory.runtime_id,
          path: directory.path,
        }),
      ),
    );
  });

  it.each([
    { workspace_id: "wrong-workspace" },
    {
      selected_project_id: "different-project",
      projects: [...projection.projects, { ...projection.projects[0], id: "different-project" }],
    },
    { selection_required: true },
    { projects: [{ ...projection.projects[0], selectable: false }] },
    { directories: [{ ...directory, runtime_id: undefined }] },
  ])("cannot bind a directory from an unauthorized selection %#", async (replacement) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ ...projection, ...replacement })),
    );

    const files = await client.fetchQuery(chatFilesOptions(scope));

    expect(files && chatDirectorySource(scope, files, directory.project_resource_id)).toBeUndefined();
  });

  it("keeps a multi-project chat unbound until the requested project is selected by the server", async () => {
    const peers = [...projection.projects, { ...projection.projects[0], id: "project-2" }];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const project = new URL(url).searchParams.get("selected_project_id");
        return Response.json({
          ...projection,
          projects: peers,
          selected_project_id: project,
          selection_required: !project,
        });
      }),
    );
    const broad = { ...scope, projectId: undefined };
    const unselected = await client.fetchQuery(chatFilesOptions(broad));

    expect(unselected && selectableChatProjects(broad, unselected).map(({ id }) => id)).toEqual([
      "project-1",
      "project-2",
    ]);
    expect(
      unselected && chatDirectorySource(broad, unselected, directory.project_resource_id),
    ).toBeUndefined();
    const selected = await client.fetchQuery(chatFilesOptions({ ...scope, projectId: "project-2" }));
    expect(
      selected &&
        chatDirectorySource({ ...scope, projectId: "project-2" }, selected, directory.project_resource_id),
    ).toMatchObject({ projectId: "project-2" });
  });

  it("aborts a pending projection when the selected session changes", () => {
    const fetchMock = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const observer = new QueryObserver(client, chatFilesOptions(scope));
    const unsubscribe = observer.subscribe(() => {});

    observer.setOptions(chatFilesOptions({ ...scope, sessionId: "session-2" }));

    expect(
      fetchMock.mock.calls.map(([url, init]) => [new URL(url).pathname, init.signal?.aborted]),
    ).toEqual([
      ["/api/chat/sessions/session-1/files", true],
      ["/api/chat/sessions/session-2/files", false],
    ]);
    unsubscribe();
  });

  it("reuses an authorized chat projection while opening child screens and reloads after dismissal", async () => {
    const fetchMock = vi.fn(async () => Response.json(projection));
    vi.stubGlobal("fetch", fetchMock);
    const options = chatFilesOptions({ ...scope, projectId: undefined });
    const parent = new QueryObserver(client, options);
    const leaveParent = parent.subscribe(() => {});
    await client.fetchQuery(options);

    const child = new QueryObserver(client, options);
    const leaveChild = child.subscribe(() => {});
    expect(child.getCurrentResult().data?.selected_project_id).toBe(projectId);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    leaveChild();
    leaveParent();

    await vi.waitFor(() => expect(client.getQueryData(options.queryKey)).toBeUndefined());
    await client.fetchQuery(options);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("surfaces no Git records for an unsupported checkout response", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ page: { versions: [] } })),
    );
    const source = chatDirectorySource(
      scope,
      { ...projection, attachments: [], tasks: [], repos: [] },
      directory.project_resource_id,
    );
    if (!source) throw new TypeError("Expected checkout binding");

    await expect(client.fetchInfiniteQuery(checkoutHistoryOptions(source))).resolves.toMatchObject({
      pages: [null],
    });
  });
});
