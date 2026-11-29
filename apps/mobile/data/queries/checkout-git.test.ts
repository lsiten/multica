// @vitest-environment node
import { InfiniteQueryObserver, QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "@/data/api";
import type { GitComparisonSelection, ProjectDirectorySource } from "@/data/project-directory";
import { checkoutBranchesOptions, checkoutChangePagesOptions, checkoutChangesOptions, checkoutHistoryOptions, checkoutIndexOptions, checkoutPatchOptions } from "./checkout-git";
import { invalidateProjectDirectories } from "./project-directory";

vi.hoisted(() => { process.env.EXPO_PUBLIC_API_URL = "https://api.example.test"; });
vi.mock("@/data/workspace-store", () => ({ getCurrentSlug: () => "unrelated-workspace" }));

const source = {
  workspaceId: "workspace", workspaceSlug: "project-workspace", userId: "owner", projectId: "project",
  runtimeId: "runtime", resourceId: "resource", rootPath: "/sample/project", chatSessionId: "chat",
} as const satisfies ProjectDirectorySource;
const head = "a".repeat(40);
const parent = "b".repeat(64);
const leaf = "c".repeat(64);
const file = { path: "src/first.ts", status: "M", preview: "text", additions: 2, deletions: 1 };
const selected = { ...file, path: "src/selected.ts" };
const filePage = (files: readonly typeof file[], next: number, total: number) => ({
  files, next_offset: next, total_files: total, has_more: next < total, additions: 2, deletions: 1,
});
const review = (versionId: string) => ({ snapshot_id: versionId, state: "draft", comment: "", merged_commit: "" });

const client = new QueryClient();
beforeEach(() => api.setToken("checkout-token"));
afterEach(() => {
  client.clear();
  api.setToken(null);
  vi.unstubAllGlobals();
});

it.each(["commit", "branch"] as const)("paginates %s change metadata and reads one pinned file only after selection", async (kind) => {
  const target = "main";
  const selection: GitComparisonSelection = kind === "commit" ? { kind, sha: head } : { kind, target };
  const header = { repository: source.rootPath, branch: "working", target, head, target_head: "e", base: "f",
    dirty: false, committed: true, commit_only: kind === "commit" };
  const commands: unknown[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    expect(new URL(url).pathname).toBe("/api/local-reviews/execute");
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer checkout-token");
    expect(new Headers(init.headers).get("X-Workspace-Slug")).toBe(source.workspaceSlug);
    const command = JSON.parse(String(init.body));
    commands.push(command);
    if (command.action === "git_manifest" && !command.version_id) return Response.json({ page: {
      version_id: parent, git_metadata_only: true, header, page: filePage([file], 1, 2), review: review(parent),
    } });
    if (command.action === "files") return Response.json({ page: {
      version_id: parent, header, page: filePage([selected], 2, 2), review: review(parent),
    } });
    if (command.action === "git_manifest" && command.file_path === selected.path) return Response.json({ page: {
      version_id: leaf, parent_version_id: parent, header, page: filePage([selected], 1, 1), review: review(leaf),
    } });
    if (command.action === "file") return Response.json({ page: {
      version_id: leaf, path: selected.path, preview: "text",
      page: { lines: [{ kind: command.offset === 0 ? "add" : "remove", text: "selected content" }],
        next_line: command.offset + 1, has_more: command.offset === 0 },
    } });
    return Response.json({}, { status: 400 });
  }));

  const changes = checkoutChangesOptions(source, selection);
  const snapshot = await client.fetchQuery(changes);
  if (!snapshot) throw new TypeError("Expected pinned comparison metadata");
  const pages = checkoutChangePagesOptions(source, snapshot);
  const next = await new InfiniteQueryObserver(client, pages).fetchNextPage();
  expect(next.data?.pages[1]?.page.files[0]?.path).toBe(selected.path);
  expect(commands).toEqual([
    expect.objectContaining({ action: "git_manifest", git_metadata_only: true, git_scope: kind, offset: 0, limit: 50,
      ...kind === "commit" ? { commit_sha: head } : { target },
      scope: "checkout", runtime_id: source.runtimeId, project_resource_id: source.resourceId, path: source.rootPath }),
    expect.objectContaining({ action: "files", version_id: parent, target, offset: 1, limit: 50 }),
  ]);
  const patch = checkoutPatchOptions(source, { snapshot, path: selected.path });
  await client.fetchInfiniteQuery(patch);
  const final = await new InfiniteQueryObserver(client, patch).fetchNextPage();

  expect(commands.slice(2)).toEqual([
    expect.objectContaining({ action: "git_manifest", version_id: parent, file_path: selected.path, target, offset: 0, limit: 1 }),
    expect.objectContaining({ action: "file", version_id: leaf, file_path: selected.path, target, offset: 0, limit: 100 }),
    expect.objectContaining({ action: "file", version_id: leaf, file_path: selected.path, target, offset: 1, limit: 100 }),
  ]);
  expect(final.data?.pages.map((page) => page?.page?.lines[0]?.kind)).toEqual(["add", "remove"]);

  client.removeQueries({ queryKey: pages.queryKey, exact: true });
  expect(await client.fetchQuery(changes)).toBe(snapshot);
  const reopened = new InfiniteQueryObserver(client, pages).getCurrentResult();
  expect(reopened.data?.pages).toEqual([snapshot]);
  expect(commands).toHaveLength(5);

  client.setQueryData(changes.queryKey, snapshot, { updatedAt: Date.now() - 16_000 });
  await client.fetchQuery(changes);
  expect(commands.at(-1)).toEqual(expect.objectContaining({ action: "git_manifest", offset: 0 }));
  expect(commands).toHaveLength(6);
});

it("refreshes working status after a file change and retains Git history across linked entry points", async () => {
  const project = { ...source, chatSessionId: undefined };
  const chat = { ...source, chatSessionId: "linked-chat" };
  const recorded: unknown[] = [];
  let currentHead = head;
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    const request = JSON.parse(String(init.body));
    recorded.push(request);
    if (request.action === "branches") return Response.json({ branches: ["refs/heads/main"] });
    if (request.action === "index") return Response.json({ page: {
      kind: "index", status: { index_id: parent, head, branch: "main", files: [] },
    } });
    return Response.json({ page: {
      head: currentHead, commits: [{ sha: request.offset === 0 ? currentHead : "c".repeat(40), subject: "commit" }],
      next_offset: request.offset + 1, has_more: request.offset === 0,
    } });
  }));
  const options = checkoutHistoryOptions(project);
  await client.fetchInfiniteQuery(options);
  const projectObserver = new InfiniteQueryObserver(client, options);
  await projectObserver.fetchNextPage();
  const chatObserver = new InfiniteQueryObserver(client, checkoutHistoryOptions(chat));
  expect(chatObserver.getCurrentResult().data?.pages).toHaveLength(2);
  expect(await client.fetchQuery(checkoutBranchesOptions(project))).toEqual(["refs/heads/main"]);
  expect(await client.fetchQuery(checkoutBranchesOptions(chat))).toEqual(["refs/heads/main"]);
  expect(recorded).toHaveLength(3);

  for (const scope of [{ runtimeId: "another-runtime" }, { userId: "another-account" }, { resourceId: "another-folder" }]) {
    const isolated = new InfiniteQueryObserver(client, checkoutHistoryOptions({ ...chat, ...scope }));
    expect(isolated.getCurrentResult().data).toBeUndefined();
  }

  const stopProject = projectObserver.subscribe(() => {});
  const stopChat = chatObserver.subscribe(() => {});
  const indexOptions = checkoutIndexOptions(project);
  await client.fetchQuery(indexOptions);
  const stopIndex = new QueryObserver(client, indexOptions).subscribe(() => {});
  try {
    await invalidateProjectDirectories(client, project, [{ ...project, paths: ["app.ts"] }]);
    expect(projectObserver.getCurrentResult().data?.pages).toHaveLength(2);
    expect(chatObserver.getCurrentResult().data?.pages).toHaveLength(2);
    expect(recorded).toHaveLength(5);
    expect(recorded.at(-1)).toMatchObject({ action: "index", index_side: "overview" });
    expect(await client.fetchQuery(checkoutBranchesOptions(chat))).toEqual(["refs/heads/main"]);
    expect(recorded).toHaveLength(5);

    await invalidateProjectDirectories(client, project, [{ ...project, rootPath: "/sample", paths: ["project"] }]);
    expect(projectObserver.getCurrentResult().data?.pages).toHaveLength(1);
    expect(chatObserver.getCurrentResult().data?.pages).toHaveLength(1);
    expect(recorded).toHaveLength(7);
    expect(recorded.slice(5)).toContainEqual(expect.objectContaining({ action: "git_history", offset: 0 }));

    currentHead = "e".repeat(40);
    await client.resetQueries({ queryKey: options.queryKey, exact: true });
    expect(projectObserver.getCurrentResult().data?.pages[0]?.head).toBe(currentHead);
    expect(recorded).toHaveLength(8);
    expect(recorded.at(-1)).toMatchObject({ action: "git_history", offset: 0 });
  } finally {
    stopProject();
    stopChat();
    stopIndex();
  }
});

it("pins HTTPS history pagination to the original HEAD and rejects a replacement", async () => {
  const recorded: unknown[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    const request = JSON.parse(String(init.body));
    recorded.push(request);
    return Response.json({ page: {
      head: request.offset === 0 ? head : "d".repeat(40),
      commits: [{ sha: head, subject: "commit" }], next_offset: request.offset + 1, has_more: request.offset === 0,
    } });
  }));
  const options = checkoutHistoryOptions(source);
  await client.fetchInfiniteQuery(options);

  const result = await new InfiniteQueryObserver(client, options).fetchNextPage();

  expect(recorded).toEqual([
    expect.objectContaining({ action: "git_history", offset: 0, limit: 50 }),
    expect.objectContaining({ action: "git_history", offset: 1, head, limit: 50 }),
  ]);
  expect(result.isFetchNextPageError).toBe(true);
  expect(result.data?.pages).toHaveLength(1);
});

it("does not offer an unpinned history continuation from a legacy first page", async () => {
  const fetchMock = vi.fn(async () => Response.json({ page: {
    commits: [{ sha: head, subject: "commit" }], next_offset: 1, has_more: true,
  } }));
  vi.stubGlobal("fetch", fetchMock);

  const options = checkoutHistoryOptions(source);
  await client.fetchInfiniteQuery(options);
  const observer = new InfiniteQueryObserver(client, options);

  expect(observer.getCurrentResult().hasNextPage).toBe(false);
  expect(fetchMock).toHaveBeenCalledOnce();
});

it("reads an uncommitted overview without capturing patches and pins both index sides on file selection", async () => {
  const status = {
    index_id: parent, head, branch: "feature",
    files: [{ path: selected.path, index_code: "M", working_code: "M", staged: true, unstaged: true,
      untracked: false, conflicted: false, unsupported: false }],
  };
  const commands: unknown[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    const request = JSON.parse(String(init.body));
    commands.push(request);
    if (request.index_side === "overview") return Response.json({ page: { kind: "index", status } });
    if (request.action === "index") return Response.json({ page: {
      kind: "index", status, [`${request.index_side}_version_id`]: leaf,
    } });
    return Response.json({ page: {
      path: selected.path, version_id: leaf, preview: "text",
      page: { lines: [{ kind: "add", text: "selected" }], next_line: 1, has_more: false },
    } });
  }));
  const overview = await client.fetchQuery(checkoutIndexOptions(source));
  expect(overview).toEqual(status);
  expect(commands).toEqual([expect.objectContaining({ action: "index", index_side: "overview" })]);
  if (!overview) throw new TypeError("Expected a current index overview");
  expect(await client.fetchQuery(checkoutIndexOptions(source))).toBe(overview);
  expect(commands).toHaveLength(1);

  for (const side of ["staged", "unstaged"] as const) {
    await client.fetchInfiniteQuery(checkoutPatchOptions(source, { status: overview, side, path: selected.path }));
  }

  expect(commands.slice(1)).toEqual((["staged", "unstaged"] as const).flatMap((side) => [
    expect.objectContaining({ action: "index", index_side: side, index_id: parent, head, branch: "feature", file_path: selected.path }),
    expect.objectContaining({ action: "file", version_id: leaf, file_path: selected.path, target: "feature", limit: 100 }),
  ]));
});

it("declines comparison results from a runtime that omits the metadata-only receipt", async () => {
  const header = { repository: source.rootPath, branch: "working", target: "main", head, target_head: "e", base: "f",
    dirty: false, committed: true, commit_only: false };
  const fetchMock = vi.fn(async () => Response.json({ page: {
    version_id: parent, header, page: filePage([file], 1, 1), review: review(parent),
  } }));
  vi.stubGlobal("fetch", fetchMock);

  const result = await client.fetchQuery(checkoutChangesOptions(source, { kind: "branch", target: "main" }));

  expect(result).toBeNull();
  expect(fetchMock).toHaveBeenCalledOnce();
});

it("refreshes an expired overview and keeps accounts and runtimes separate", async () => {
  const status = { index_id: parent, head, branch: "feature", files: [] };
  const fetchMock = vi.fn(async () => Response.json({ page: { kind: "index", status } }));
  vi.stubGlobal("fetch", fetchMock);
  const options = checkoutIndexOptions(source);
  const initial = await client.fetchQuery(options);
  expect(initial).toEqual(status);
  expect(await client.fetchQuery(options)).toBe(initial);
  expect(fetchMock).toHaveBeenCalledTimes(1);

  client.setQueryData(options.queryKey, initial, { updatedAt: Date.now() - 16_000 });
  await client.fetchQuery(options);
  await client.fetchQuery(checkoutIndexOptions({ ...source, userId: "another-owner" }));
  await client.fetchQuery(checkoutIndexOptions({ ...source, runtimeId: "another-runtime" }));
  expect(fetchMock).toHaveBeenCalledTimes(4);
});

it("refuses to read patch rows when the selected leaf changes the pinned comparison", async () => {
  const header = { repository: source.rootPath, branch: "working", target: "main", head, target_head: "e", base: "f",
    dirty: false, committed: true, commit_only: false };
  const fetchMock = vi.fn(async () => Response.json({ page: {
    version_id: leaf, parent_version_id: parent, header: { ...header, base: "changed" },
    page: filePage([file], 1, 1), review: review(leaf),
  } }));
  vi.stubGlobal("fetch", fetchMock);

  const result = await client.fetchInfiniteQuery(checkoutPatchOptions(source, {
    snapshot: { version_id: parent, header }, path: file.path,
  }));

  expect(result.pages).toEqual([null]);
  expect(fetchMock).toHaveBeenCalledOnce();
});
