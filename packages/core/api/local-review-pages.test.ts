// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { ApiClient } from "./client";
import { z } from "zod";
import { setCurrentWorkspace } from "../platform/workspace-storage";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  setCurrentWorkspace(null, null);
});
const id = "a".repeat(64);
const request = { task_id: "task", workspace_id: "ws", path: "/repo", target: "main", action: "file", version_id: id, file_path: "file.txt" } as const;
const page = { version_id: id, path: "file.txt", preview: "text", page: { lines: [], next_line: 0, has_more: false } };

it("reads the same file at its moved path through the HTTP client's identity contract", async () => {
  const fileId = "66f46490-15d2-43ca-bdbb-89a18617dd9e";
  vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: RequestInit) => {
    if (typeof init?.body !== "string") throw new Error("Missing JSON request");
    const input = z.object({ file_id: z.string().optional() }).parse(JSON.parse(init.body));
    if (input.file_id !== fileId) return new Response(JSON.stringify({ error: "Old path missing" }), { status: 404 });
    return new Response(JSON.stringify({ page: { file_id: fileId, path: "moved.md", content: { text: "Retained body", encoding: "utf8", offset: 0, next_offset: 13, size: 13, has_more: false } } }), { status: 200 });
  }));

  const result = await new ApiClient("https://api.example.test").executePagedLocalReview({ task_id: "task", workspace_id: "ws", path: "/root", action: "file_content", relative_path: "old.md", file_id: fileId });

  expect(result).toMatchObject({ file_id: fileId, path: "moved.md", content: { text: "Retained body" } });
});

it("preserves a file operation and its receipt across the HTTP relay contract", async () => {
  let body: unknown;
  const receipt = { kind: "file_operation", command_id: "create-once", operation: "create_file", path: "created.md", directory: false };
  vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: RequestInit) => {
    if (typeof init?.body !== "string") throw new Error("Missing JSON request");
    body = JSON.parse(init.body);
    return new Response(JSON.stringify({ page: receipt }), { status: 200 });
  }));
  const result = await new ApiClient("https://api.example.test").executePagedLocalReview({ task_id: "task", workspace_id: "ws", path: "/root", action: "file_operation", command_id: "create-once", file_operation: { kind: "create_file", path: "created.md", content: "new body" } });
  expect(body).toMatchObject({ action: "file_operation", command_id: "create-once", file_operation: { kind: "create_file", path: "created.md", content: "new body" } });
  expect(result).toEqual(receipt);
});

it("forwards the project resource and relative file path for taskless directory previews", async () => {
  let body: unknown;
  vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: RequestInit) => {
    if (typeof init?.body !== "string") throw new Error("Missing JSON request");
    body = JSON.parse(init.body);
    return new Response(JSON.stringify({ page: { path: "src/app.ts", content: { text: "hello", encoding: "utf8", offset: 0, next_offset: 5, size: 5, has_more: false } } }), { status: 200 });
  }));

  await new ApiClient("https://api.example.test").executePagedLocalReview({ workspace_id: "ws", project_resource_id: "resource", runtime_id: "runtime", path: "/project", action: "file_content", relative_path: "src/app.ts" });

  expect(body).toMatchObject({ task_id: "", project_resource_id: "resource", runtime_id: "runtime", relative_path: "src/app.ts", action: "file_content" });
});

it("forwards the checkout side and accepts a combined response from a legacy daemon", async () => {
  const legacy = {
    kind: "index", version_id: id, staged_version_id: "b".repeat(64), unstaged_version_id: "c".repeat(64),
    status: { branch: "feature", head: "d".repeat(40), index_id: "e".repeat(64), files: [] },
  };
  vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: RequestInit) => {
    if (typeof init?.body !== "string") throw new Error("Missing JSON request");
    const input = z.object({ action: z.literal("index"), scope: z.literal("checkout"), index_side: z.literal("staged") });
    input.parse(JSON.parse(init.body));
    return new Response(JSON.stringify({ page: legacy }), { status: 200 });
  }));

  const result = await new ApiClient("https://api.example.test").executePagedLocalReview({
    task_id: "task", workspace_id: "ws", path: "/repo", action: "index", scope: "checkout", index_side: "staged",
  });

  expect(result).toEqual(legacy);
});

it("forwards the selected checkout path and pins needed for a lazy snapshot", async () => {
  const status = { branch: "feature", head: "d".repeat(40), index_id: "e".repeat(64), files: [] };
  const receipt = { kind: "index", unstaged_version_id: id, status };
  vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: RequestInit) => {
    if (typeof init?.body !== "string") throw new Error("Missing JSON request");
    z.object({
      action: z.literal("index"), scope: z.literal("checkout"), index_side: z.literal("unstaged"), file_path: z.literal("literal[1].md"),
      branch: z.literal(status.branch), head: z.literal(status.head), index_id: z.literal(status.index_id),
    }).parse(JSON.parse(init.body));
    return Response.json({ page: receipt });
  }));

  await expect(new ApiClient("https://api.example.test").executePagedLocalReview({
    workspace_id: "ws", project_resource_id: "resource", path: "/repo", action: "index", scope: "checkout", index_side: "unstaged",
    file_path: "literal[1].md", branch: status.branch, head: status.head, index_id: status.index_id,
  })).resolves.toEqual(receipt);
});

it("opts into comparison metadata and validates the selected Git file receipt", async () => {
  const baseInput = { workspace_id: "ws", project_resource_id: "resource", path: "/repo", action: "git_manifest", scope: "checkout", target: "main" } as const;
  const leafId = "b".repeat(64);
  const header = { repository: "/repo", branch: "feature", target: "main", head: "c".repeat(40), target_head: "d".repeat(40),
    base: "e".repeat(40), dirty: false, committed: true };
  const page = { files: [{ path: "src/entry.ts", status: "modified", preview: "text", additions: 1, deletions: 1 }],
    total_files: 1, next_offset: 1, has_more: false, additions: 1, deletions: 1 };
  const review = { snapshot_id: id, state: "draft", comment: "", merged_commit: "", events: [] };
  const metadata = { version_id: id, header, page, review, git_metadata_only: true };
  const leaf = { version_id: leafId, parent_version_id: id, header, page, review: { ...review, snapshot_id: leafId } };
  const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
    if (typeof init?.body !== "string") throw new Error("Missing request body");
    const input = z.object({ git_metadata_only: z.literal(true).optional(), version_id: z.string().optional(), file_path: z.string().optional() }).parse(JSON.parse(init.body));
    if (!input.version_id && input.git_metadata_only) return Response.json({ page: metadata });
    if (input.version_id === id && input.file_path === "src/entry.ts") return Response.json({ page: leaf });
    return new Response(null, { status: 400 });
  });
  vi.stubGlobal("fetch", fetchMock);
  const client = new ApiClient("https://api.example.test");

  await expect(client.executePagedLocalReview({ ...baseInput, git_scope: "branch", git_metadata_only: true })).resolves.toEqual(metadata);
  const selection = { ...baseInput, version_id: id, file_path: "src/entry.ts" };
  await expect(client.executePagedLocalReview(selection)).resolves.toEqual(leaf);
  fetchMock.mockResolvedValueOnce(Response.json({ page: { ...leaf, parent_version_id: leafId } }));
  await expect(client.executePagedLocalReview(selection)).rejects.toThrow("Git comparison file identity mismatch");
  fetchMock.mockResolvedValueOnce(Response.json({ page: { ...leaf, page: { ...page, files: [{ ...page.files[0], path: "another.ts" }] } } }));
  await expect(client.executePagedLocalReview(selection)).rejects.toThrow("Git comparison file identity mismatch");
  fetchMock.mockResolvedValueOnce(Response.json({ page: { version_id: id, header, page, review } }));
  await expect(client.executePagedLocalReview({ ...baseInput, git_scope: "branch", git_metadata_only: true })).resolves.toEqual({ version_id: id, header, page, review });
});

it("requests one pinned file page through the relay", async () => {
  const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ page }), { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  expect(await new ApiClient("https://api.example.test").executePagedLocalReview(request)).toEqual(page);
  expect(fetchMock).toHaveBeenCalledWith("https://api.example.test/api/local-reviews/execute", expect.objectContaining({
    method: "POST", body: JSON.stringify({ task_id: "task", path: "/repo", target: "main", action: "file", version_id: id, file_path: "file.txt", offset: 0, limit: 100 }),
  }));
});

it("requests saved review versions without a target branch", async () => {
  const versions = { versions: [{ version_id: id, updated_at: "2026-11-16T10:00:00.000Z", header: { repository: "/repo", branch: "feature", target: "main", head: "b".repeat(40), target_head: "c".repeat(40), base: "d".repeat(40), dirty: true, committed: false } }] };
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ page: versions }), { status: 200 })));
  const result = await new ApiClient("https://api.example.test").executePagedLocalReview({ task_id: "task", workspace_id: "ws", path: "/repo", action: "versions" });
  expect(result).toEqual(versions);
});

it("forwards the explicit review scope without changing legacy payloads", async () => {
  let body: unknown;
  vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: RequestInit) => {
    body = JSON.parse(String(init?.body));
    return new Response(JSON.stringify({ page }), { status: 200 });
  }));
  await new ApiClient("https://api.example.test").executePagedLocalReview({ ...request, scope: "run" });
  expect(body).toMatchObject({ scope: "run", task_id: "task" });
});

it("rejects a mismatched page returned by the relay", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ page: { ...page, version_id: "b".repeat(64) } }), { status: 200 })));
  await expect(new ApiClient("https://api.example.test").executePagedLocalReview(request)).rejects.toThrow("Review version mismatch");
});

it.each([{}, { local_review_supported: true }, { local_review_paging_supported: false }, { local_review_paging_supported: "yes" }])("does not mistake legacy capabilities for paging support", async (config) => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify(config), { status: 200 })));
  expect(await new ApiClient("https://api.example.test").supportsPagedLocalMR()).toBe(false);
});

it("uses one config GET for directory, Git and file operation capability checks", async () => {
  const calls: Array<{ method: string; path: string; workspace: string | null; action?: string; status: number; response: unknown }> = [];
  const relayRequest = z.object({ action: z.enum(["workspace_files", "branches", "file_operation"]) });
  const receipt = { kind: "file_operation", command_id: "create-1", operation: "create_file", path: "new.md", directory: false };
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    expect(headers.get("Authorization")).toBe("Bearer test-session");
    const action = path === "/api/local-reviews/execute" ? relayRequest.parse(JSON.parse(String(init?.body))).action : undefined;
    const response = path === "/api/config"
      ? { local_review_paging_supported: true, local_review_index_supported: true, workspace_file_operations_supported: true, workspace_file_selection_supported: "invalid" }
      : action === "workspace_files"
        ? { page: { path: "/repo", recursive: false, entries: [], next_offset: 0, has_more: false } }
        : action === "file_operation" ? { page: receipt } : { branches: ["refs/heads/main"] };
    calls.push({ method, path, workspace: headers.get("X-Workspace-Slug"), action, status: 200, response });
    return Response.json(response);
  }));
  const client = new ApiClient("https://api.example.test");
  client.setToken("test-session");
  setCurrentWorkspace("ws", "ws-id");

  expect(await client.supportsPagedLocalMR()).toBe(true);
  const directory = await client.executePagedLocalReview({ task_id: "task", workspace_id: "ws-id", path: "/repo", action: "workspace_files", recursive: false });
  setCurrentWorkspace("other-ws", "other-ws-id");
  expect(await client.supportsPagedLocalMR()).toBe(true);
  const branches = await client.executePagedLocalReview({ task_id: "task", workspace_id: "other-ws-id", path: "/repo", scope: "checkout", action: "branches" });
  expect(await client.supportsLocalIndex()).toBe(true);
  const capabilities = await client.getWorkspaceFileOperationCapabilities();
  expect(capabilities).toEqual({ workspace_file_operations_supported: true, workspace_file_selection_supported: false });
  const file = await client.executePagedLocalReview({
    task_id: "task", workspace_id: "other-ws-id", path: "/repo", action: "file_operation",
    command_id: "create-1", file_operation: { kind: "create_file", path: "new.md" },
  });

  console.info("Directory, Git and file operation fetch-boundary trace", JSON.stringify(calls));
  expect(directory).toMatchObject({ path: "/repo", entries: [] });
  expect(branches).toEqual({ branches: ["refs/heads/main"] });
  expect(file).toEqual(receipt);
  expect(calls.map(({ method, path }) => `${method} ${path}`)).toEqual([
    "GET /api/config", "POST /api/local-reviews/execute", "POST /api/local-reviews/execute", "POST /api/local-reviews/execute",
  ]);
  expect(calls.slice(1).map(({ workspace }) => workspace)).toEqual(["ws", "other-ws", "other-ws"]);
});

it("cancels a pending config transport after its last reader cancels", async () => {
  const controller = new AbortController();
  const fetchMock = vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
  }));
  vi.stubGlobal("fetch", fetchMock);
  const client = new ApiClient("https://api.example.test");
  const reading = client.supportsPagedLocalMR(controller.signal);
  controller.abort();

  await expect(reading).rejects.toMatchObject({ name: "AbortError" });
  expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
});

it("coalesces concurrent capability readers and cancels only the reader that aborted", async () => {
  const controller = new AbortController();
  const response = Promise.withResolvers<Response>();
  const fetchMock = vi.fn((_url: string, _init?: RequestInit) => response.promise);
  vi.stubGlobal("fetch", fetchMock);
  const client = new ApiClient("https://api.example.test");

  const cancelled = client.supportsPagedLocalMR(controller.signal);
  const retained = client.getWorkspaceFileOperationCapabilities();
  controller.abort();
  await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
  expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
  response.resolve(Response.json({ workspace_file_operations_supported: true }));

  await expect(retained).resolves.toMatchObject({ workspace_file_operations_supported: true });
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it.each([
  { label: "HTTP failure", response: () => Response.json({ error: "Temporarily unavailable" }, { status: 503 }), error: { status: 503, message: "Temporarily unavailable" } },
  { label: "malformed response", response: () => Response.json(null), error: { name: "ZodError" } },
])("retrieves a fresh config after a $label", async ({ response, error }) => {
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(response())
    .mockResolvedValueOnce(Response.json({ local_review_paging_supported: true }));
  vi.stubGlobal("fetch", fetchMock);
  const client = new ApiClient("https://api.example.test");

  await expect(client.supportsPagedLocalMR()).rejects.toMatchObject(error);
  await expect(client.supportsPagedLocalMR()).resolves.toBe(true);
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it("treats an unreadable file capability response as unsupported and retries on the next lookup", async () => {
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce(Response.json(null))
    .mockResolvedValueOnce(Response.json({ workspace_file_operations_supported: true, workspace_file_selection_supported: true })));
  const client = new ApiClient("https://api.example.test");

  await expect(client.getWorkspaceFileOperationCapabilities()).resolves.toEqual({});
  await expect(client.getWorkspaceFileOperationCapabilities()).resolves.toEqual({
    workspace_file_operations_supported: true,
    workspace_file_selection_supported: true,
  });
});

it("refreshes a warm config once its short cache lifetime expires", async () => {
  const now = vi.spyOn(Date, "now").mockReturnValue(10);
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(Response.json({ local_review_paging_supported: true }))
    .mockResolvedValueOnce(Response.json({ local_review_paging_supported: false }));
  vi.stubGlobal("fetch", fetchMock);
  const client = new ApiClient("https://api.example.test");
  expect(await client.supportsPagedLocalMR()).toBe(true);
  now.mockReturnValue(30_009);
  expect(await client.supportsPagedLocalMR()).toBe(true);
  now.mockReturnValue(30_010);
  expect(await client.supportsPagedLocalMR()).toBe(false);
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it("ignores an old credential's pending config after desktop storage renews the session", async () => {
  const previous = Promise.withResolvers<Response>();
  let token = "previous-session";
  const config = vi.fn(async (_url: string, init?: RequestInit) => {
    return new Headers(init?.headers).get("Authorization") === "Bearer previous-session"
      ? previous.promise : Response.json({ local_review_paging_supported: false });
  });
  vi.stubGlobal("fetch", config);
  const client = new ApiClient("https://api.example.test", { getToken: () => token });
  const stale = client.getWorkspaceFileOperationCapabilities();
  token = "current-session";
  expect(await client.supportsPagedLocalMR()).toBe(false);
  previous.resolve(Response.json({ local_review_paging_supported: true }));

  await expect(stale).rejects.toMatchObject({ name: "AbortError" });
  expect(await client.supportsPagedLocalMR()).toBe(false);
  expect(config).toHaveBeenCalledTimes(2);
});

it("refreshes a warm config when the cookie session or backend changes", async () => {
  const document = { cookie: "multica_csrf_session=first-session" };
  vi.stubGlobal("document", document);
  const fetchMock = vi.fn(async (url: string) => Response.json({
    local_review_paging_supported: new URL(url).host === "api.example.test" && document.cookie === "multica_csrf_session=first-session",
  }));
  vi.stubGlobal("fetch", fetchMock);
  const client = new ApiClient("https://api.example.test");
  expect(await client.supportsPagedLocalMR()).toBe(true);
  expect(await new ApiClient("https://other.example.test").supportsPagedLocalMR()).toBe(false);
  document.cookie = "multica_csrf_session=second-session";
  expect(await client.supportsPagedLocalMR()).toBe(false);

  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
    "https://api.example.test/api/config", "https://other.example.test/api/config", "https://api.example.test/api/config",
  ]);
});

it("propagates reader cancellation into the page HTTP request", async () => {
  const controller = new AbortController();
  let transportSignal: AbortSignal | null | undefined;
  vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: RequestInit) => {
    transportSignal = init?.signal;
    return new Response(JSON.stringify({ page }), { status: 200 });
  }));
  const client = new ApiClient("https://api.example.test");
  await client.executePagedLocalReview(request, controller.signal);
  controller.abort();
  expect(transportSignal?.aborted).toBe(true);
});

it("propagates cancellation to branch discovery without changing its payload", async () => {
  const controller = new AbortController();
  let transportSignal: AbortSignal | null | undefined;
  const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
    transportSignal = init?.signal;
    return new Response(JSON.stringify({ branches: ["main"] }), { status: 200 });
  });
  vi.stubGlobal("fetch", fetchMock);
  const client = new ApiClient("https://api.example.test");
  await client.listLocalReviewBranches({ task_id: "task", workspace_id: "ws", path: "/repo", target: "main" }, controller.signal);
  controller.abort();
  expect(transportSignal?.aborted).toBe(true);
  expect(fetchMock).toHaveBeenCalledWith("https://api.example.test/api/local-reviews/execute", expect.objectContaining({ body: JSON.stringify({ task_id: "task", path: "/repo", action: "branches" }) }));
});

it("preserves shallow directory mode and its cursor through the relay",async()=>{
 let body:unknown;
 vi.stubGlobal("fetch",vi.fn(async(_url:unknown,init?:RequestInit)=>{
  body=JSON.parse(String(init?.body));
  return new Response(JSON.stringify({page:{path:"/project",recursive:false,entries:[],next_offset:500,has_more:false}}),{status:200});
 }));
 await new ApiClient("https://api.example.test").executePagedLocalReview({workspace_id:"ws",project_resource_id:"resource",path:"/project",action:"workspace_files",recursive:false,relative_path:".",offset:500,limit:500});
 expect(body).toMatchObject({recursive:false,relative_path:".",offset:500,limit:500});
});

it("requires a pinned directory continuation to return the selected listing revision", async () => {
  const revision = "a".repeat(64);
  const request = {
    workspace_id: "ws", project_resource_id: "resource", path: "/project",
    action: "workspace_files", recursive: false, relative_path: ".", offset: 100, snapshot_id: revision,
  } as const;
  const page = { path: "/project", recursive: false, entries: [], next_offset: 100, has_more: false };
  const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
    expect(JSON.parse(String(init?.body))).toMatchObject({ snapshot_id: revision, offset: 100 });
    return Response.json({ page: { ...page, listing_revision: revision } });
  });
  vi.stubGlobal("fetch", fetchMock);
  const client = new ApiClient("https://api.example.test");
  await expect(client.executePagedLocalReview(request)).resolves.toMatchObject({ listing_revision: revision });
  fetchMock.mockResolvedValueOnce(Response.json({ page: { ...page, listing_revision: "b".repeat(64) } }));
  fetchMock.mockResolvedValueOnce(Response.json({ page: { ...page, listing_revision: "malformed" } }));
  await expect(client.executePagedLocalReview(request)).rejects.toThrow("Directory changed");
  await expect(client.executePagedLocalReview(request)).rejects.toThrow();
});

it("sends the selected checkout commit through the HTTP relay", async () => {
  const sha = "1".repeat(40);
  const manifest = { version_id: id, header: { repository: "/repo", branch: "feature", target: "", head: sha, target_head: "", base: "", dirty: false, committed: true, commit_only: true }, page: { files: [], total_files: 0, next_offset: 0, has_more: false, additions: 0, deletions: 0 }, review: { snapshot_id: id, state: "draft", comment: "", merged_commit: "" } };
  vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: RequestInit) => {
    const input = z.object({ scope: z.literal("checkout"), git_scope: z.literal("commit"), commit_sha: z.literal(sha), project_resource_id: z.literal("resource") }).parse(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ page: { ...manifest, header: { ...manifest.header, head: input.commit_sha } } }), { status: 200 });
  }));
  expect(await new ApiClient("https://api.example.test").executePagedLocalReview({ workspace_id: "ws", project_resource_id: "resource", path: "/repo", scope: "checkout", action: "git_manifest", git_scope: "commit", commit_sha: sha })).toMatchObject({ header: { head: sha } });
});

it("parses checkout refs from the branch relay envelope", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ branches: ["refs/heads/main", "refs/remotes/origin/main"] }), { status: 200 })));
  expect(await new ApiClient("https://api.example.test").executePagedLocalReview({ task_id: "task", workspace_id: "ws", path: "/repo", scope: "checkout", action: "branches" })).toEqual({ branches: ["refs/heads/main", "refs/remotes/origin/main"] });
});

it.each(["submit", "approve", "request_changes", "merge", "merge_selected", "stage", "unstage", "commit"] as const)("rejects retired %s without sending HTTP", async (action) => {
  const fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  await expect(new ApiClient("https://api.example.test").executePagedLocalReview({ ...request, action })).rejects.toThrow("local_review_workflow_retired");
  expect(fetchMock).not.toHaveBeenCalled();
});

it.each(["submit", "approve", "request_changes", "merge"] as const)("rejects legacy %s without sending HTTP", async (action) => {
  const fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  await expect(new ApiClient("https://api.example.test").executeLocalReview({ task_id: "task", workspace_id: "ws", path: "/repo", target: "main", action })).rejects.toThrow("local_review_workflow_retired");
  expect(fetchMock).not.toHaveBeenCalled();
});

it("sends registered directory writes and trash reads in their saved workspace scope", async () => {
  setCurrentWorkspace("another-workspace", "other-workspace-id");
  const root = "/registered";
  const fileId = "66f46490-15d2-43ca-bdbb-89a18617dd9e";
  const directory = { workspace_id: "ws", project_resource_id: "resource", runtime_id: "runtime", scope: "directory", path: root } as const;
  const move = { kind: "move", path: "first.md", destination: "next/second.md", expected_file_id: fileId } as const;
  const receipt = {
    kind: "file_operation", command_id: "registered-move", operation_id: "admitted",
    path: move.path, operation: move.kind, destination: move.destination, directory: false,
    file_id: fileId, directory_id: id, directory_revision: 7,
  };
  let wrongFile = false;
  const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    if (headers.get("X-Workspace-ID") !== "ws" || headers.get("X-Workspace-Slug") !== ""
      || typeof init.body !== "string") return new Response(null, { status: 403 });
    const scoped = z.object({
      task_id: z.literal(""), project_resource_id: z.literal("resource"), runtime_id: z.literal("runtime"),
      scope: z.literal("directory"), path: z.literal(root), action: z.enum(["file_operation", "workspace_trash"]),
      file_operation: z.object({ expected_file_id: z.literal(fileId) }).optional(),
    }).parse(JSON.parse(init.body));
    if (scoped.action === "workspace_trash") return Response.json({ page: {
      kind: "workspace_trash", path: root, items: [], next_offset: 0, has_more: false,
    } });
    if (!scoped.file_operation) return new Response(null, { status: 400 });
    return Response.json({ page: { ...receipt, file_id: wrongFile ? "44444444-4444-4444-8444-444444444444" : fileId } });
  });
  vi.stubGlobal("fetch", fetchMock);
  const client = new ApiClient("https://api.example.test");
  const request = { ...directory, action: "file_operation", command_id: "registered-move", file_operation: move } as const;

  expect(await client.executePagedLocalReview(request)).toEqual(receipt);
  expect(await client.executePagedLocalReview({ ...directory, action: "workspace_trash" })).toMatchObject({ path: root, items: [] });
  wrongFile = true;
  await expect(client.executePagedLocalReview(request)).rejects.toThrow("receipt identifies another file");
  await expect(client.executePagedLocalReview({ ...request, file_operation: { ...move, expected_file_id: undefined } })).rejects.toThrow("selected file identity");
});
