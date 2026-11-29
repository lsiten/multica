// @vitest-environment node
import { focusManager, InfiniteQueryObserver, onlineManager, QueryClient, QueryObserver } from "@tanstack/react-query";
import type { RuntimeDevice } from "@multica/core/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/data/api";
import { findProjectDirectoryRuntime, type ProjectDirectorySource } from "@/data/project-directory";
import { directoryEntriesOptions, directoryPreviewOptions, invalidateProjectDirectories, refreshDirectoryEntries, watchDirectoryEntries } from "./project-directory";

vi.hoisted(() => {
  process.env.EXPO_PUBLIC_API_URL = "https://api.example.test";
});
vi.mock("@/data/workspace-store", () => ({ getCurrentSlug: () => "other-workspace" }));

const source = {
  workspaceId: "workspace-id",
  workspaceSlug: "fixture-workspace",
  userId: "owner-id",
  projectId: "project-id",
  resourceId: "resource-id",
  runtimeId: "runtime-id",
  rootPath: "/sample/project",
} as const satisfies ProjectDirectorySource;
const directory = { directory: true, path: "src", size: 0 } as const;
const file = { directory: false, path: "README.md", size: 12 } as const;

describe("native project directory on the authenticated API", () => {
  const client = new QueryClient();

  beforeEach(() => {
    api.setToken("mobile-test-token");
  });

  afterEach(() => {
    client.clear();
    api.setToken(null);
    vi.unstubAllGlobals();
  });

  it("discards the initial preview response that was in flight when a file changed", async () => {
    const oldResponse = Promise.withResolvers<Response>();
    const oldStarted = Promise.withResolvers<AbortSignal>();
    const page = (text: string) => Response.json({ page: {
      path: file.path,
      content: { encoding: "utf8", text, offset: 0, next_offset: text.length, size: text.length, has_more: false },
    } });
    const fetchMock = vi.fn<(_url: string, init: RequestInit) => Promise<Response>>().mockImplementationOnce(async (_url, init) => {
      if (!init.signal) throw new Error("Missing preview request signal");
      oldStarted.resolve(init.signal);
      return oldResponse.promise;
    }).mockImplementation(async () => page("new preview"));
    vi.stubGlobal("fetch", fetchMock);
    const observer = new QueryObserver(client, directoryPreviewOptions(source, file.path));
    const stop = observer.subscribe(() => {});
    try {
      const signal = await oldStarted.promise;
      const refreshed = invalidateProjectDirectories(client, source, [{ ...source, paths: [file.path] }]);
      oldResponse.resolve(page("old preview"));
      await refreshed;
      expect(signal.aborted).toBe(true);
      expect(observer.getCurrentResult().data).toMatchObject({ text: "new preview" });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      stop();
    }
  });

  it("loads only the requested shallow page and advances the server's offset on demand", async () => {
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const { offset, relative_path } = JSON.parse(String(init.body));
      return Response.json({
        page: {
          path: source.rootPath,
          entries: relative_path ? [{ ...file, path: "src/example.ts" }] : offset === 0 ? [directory] : [file],
          recursive: false,
          next_offset: offset === 0 ? 2 : 3,
          has_more: !relative_path && offset === 0,
        },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const rootQuery = directoryEntriesOptions(source, "");
    const root = await client.fetchInfiniteQuery(rootQuery);

    expect(root.pages).toEqual([{ entries: [directory], nextOffset: 2 }]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const listObserver = new InfiniteQueryObserver(client, rootQuery);
    const secondPage = await listObserver.fetchNextPage();
    expect(secondPage.data?.pages.flatMap((page) => page?.entries)).toEqual([directory, file]);
    const nested = await client.fetchInfiniteQuery(directoryEntriesOptions(source, directory.path));
    expect(nested.pages[0]?.entries[0]?.path).toBe("src/example.ts");
    expect(fetchMock.mock.calls.map(([url, init]) => [url, new Headers(init.headers), JSON.parse(String(init.body))])).toEqual(
      ["", "", "src"].map((relativePath, index) => [
        "https://api.example.test/api/local-reviews/execute",
        expect.any(Headers),
        expect.objectContaining({
          action: "workspace_files", recursive: false, relative_path: relativePath,
          offset: index === 1 ? 2 : 0, limit: 100, scope: "directory",
          path: source.rootPath, project_resource_id: source.resourceId, runtime_id: source.runtimeId,
        }),
      ]),
    );
    const headers = new Headers(fetchMock.mock.calls[0]?.[1].headers);
    expect(headers.get("Authorization")).toBe("Bearer mobile-test-token");
    expect(headers.get("X-Workspace-Slug")).toBe(source.workspaceSlug);
  });

  it("reuses a registered directory between project and chat while isolating accounts and runtimes", async () => {
    let updated = false;
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const { runtime_id } = JSON.parse(String(init.body));
      return Response.json({ page: {
        path: source.rootPath, recursive: false, next_offset: 1, has_more: false,
        entries: runtime_id === source.runtimeId && !updated ? [directory] : [file],
      } });
    });
    vi.stubGlobal("fetch", fetchMock);
    const root = directoryEntriesOptions(source, "");
    await client.fetchInfiniteQuery(root);
    const project = new InfiniteQueryObserver(client, root);
    const stopProject = project.subscribe(() => {});
    const chat = new InfiniteQueryObserver(client, directoryEntriesOptions({ ...source, chatSessionId: "linked-chat" }, ""));
    const stop = chat.subscribe(() => {});
    try {
      expect(chat.getCurrentResult().data?.pages[0]?.entries).toEqual([directory]);
      expect(fetchMock).toHaveBeenCalledOnce();

      const otherRuntime = await client.fetchInfiniteQuery(directoryEntriesOptions({ ...source, runtimeId: "other-runtime" }, ""));
      expect(otherRuntime.pages[0]?.entries).toEqual([file]);
      for (const scope of [{ userId: "other-user" }, { workspaceId: "other-workspace" }, { resourceId: "other-resource" }]) {
        const unrelated = new InfiniteQueryObserver(client, directoryEntriesOptions({ ...source, ...scope }, ""));
        expect(unrelated.getCurrentResult().data).toBeUndefined();
      }
      expect(fetchMock).toHaveBeenCalledTimes(2);

      updated = true;
      await refreshDirectoryEntries(client, source, "");
      expect(project.getCurrentResult().data?.pages[0]?.entries).toEqual([file]);
      expect(chat.getCurrentResult().data?.pages[0]?.entries).toEqual([file]);
      expect(fetchMock).toHaveBeenCalledTimes(3);
    } finally {
      stop();
      stopProject();
    }
  });

  it("requests a single 64 KiB range from the selected file", async () => {
    const partial = {
      text: "x".repeat(65_533) + "界",
      encoding: "utf8",
      offset: 0,
      next_offset: 65_536,
      size: 65_540,
      has_more: true,
    };
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => Response.json({
      page: { path: file.path, content: partial },
    }));
    vi.stubGlobal("fetch", fetchMock);

    const preview = await client.fetchQuery(directoryPreviewOptions(source, file.path));

    expect(preview).toEqual(partial);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1].body))).toMatchObject({
      action: "file_content", relative_path: "README.md", offset: 0, limit: 65_536,
      path: source.rootPath, project_resource_id: source.resourceId, runtime_id: source.runtimeId,
    });
  });

  it.each(["open", "foreground", "reconnect"] as const)("rechecks only the first stale directory page on %s", async (resume) => {
    let changed = false;
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const { offset } = JSON.parse(String(init.body));
      return Response.json({ page: {
        path: source.rootPath, recursive: false, next_offset: offset + 1, has_more: offset === 0,
        entries: offset === 0 ? [changed ? { ...file, path: "new.md" } : directory] : [file],
        listing_revision: (changed ? "b" : "a").repeat(64),
      } });
    });
    vi.stubGlobal("fetch", fetchMock);
    const options = directoryEntriesOptions(source, "");
    const observer = new InfiniteQueryObserver(client, options);
    const unsubscribe = observer.subscribe(() => {});
    let unwatch: (() => void) | undefined;
    try {
      await observer.refetch();
      const previous = await observer.fetchNextPage();
      expect(previous.data?.pages.flatMap((page) => page?.entries)).toEqual([directory, file]);
      const unwatchFresh = watchDirectoryEntries(client, source, "");
      unwatchFresh();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      client.setQueryData(options.queryKey, previous.data, { updatedAt: Date.now() - 61_000 });
      changed = true;
      if (resume === "foreground") focusManager.setFocused(false);
      if (resume === "reconnect") onlineManager.setOnline(false);
      unwatch = watchDirectoryEntries(client, source, "");
      if (resume !== "open") expect(fetchMock).toHaveBeenCalledTimes(2);
      if (resume === "foreground") focusManager.setFocused(true);
      if (resume === "reconnect") onlineManager.setOnline(true);

      await vi.waitFor(() => {
        expect(observer.getCurrentResult().isFetching).toBe(false);
        expect(observer.getCurrentResult().data?.pages.flatMap((page) => page?.entries.map(({ path }) => path)))
          .toEqual(["new.md"]);
      });
      expect(fetchMock).toHaveBeenCalledTimes(3);
      await observer.fetchNextPage();
      expect(fetchMock.mock.calls.map(([, init]) => {
        const { offset, snapshot_id } = JSON.parse(String(init.body));
        return [offset, snapshot_id];
      })).toEqual([[0, undefined], [1, "a".repeat(64)], [0, undefined], [1, "b".repeat(64)]]);
    } finally {
      unwatch?.();
      unsubscribe();
      focusManager.setFocused(undefined);
      onlineManager.setOnline(true);
    }
  });

  it("keeps the first listing when the directory changes and restarts it on refresh", async () => {
    const oldRevision = "a".repeat(64);
    const newRevision = "b".repeat(64);
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const { offset, snapshot_id } = JSON.parse(String(init.body));
      if (offset === 0) {
        const refreshed = fetchMock.mock.calls.length > 1;
        return Response.json({
          page: {
            path: source.rootPath, recursive: false, entries: refreshed ? [file] : [directory],
            next_offset: 1, has_more: !refreshed, listing_revision: refreshed ? newRevision : oldRevision,
          },
        });
      }
      expect(snapshot_id).toBe(oldRevision);
      return Response.json({ error: "directory changed; refresh to continue" }, { status: 409 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const options = directoryEntriesOptions(source, "");
    await client.fetchInfiniteQuery(options);
    const observer = new InfiniteQueryObserver(client, options);
    const stale = await observer.fetchNextPage();
    expect(stale.isFetchNextPageError).toBe(true);
    expect(stale.data?.pages.flatMap((page) => page?.entries)).toEqual([directory]);
    const refreshed = await observer.refetch();
    expect(refreshed.data?.pages.flatMap((page) => page?.entries)).toEqual([file]);
    expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init.body)).offset)).toEqual([0, 1, 0]);
  });

  it("requests only the first page on retry after loading multiple directory pages", async () => {
    const oldRevision = "a".repeat(64);
    const newRevision = "b".repeat(64);
    const freshPage = Promise.withResolvers<Response>();
    const page = (entries: (typeof file | typeof directory)[], next: number, revision: string, hasMore: boolean) =>
      Response.json({ page: {
        path: source.rootPath, recursive: false, entries,
        next_offset: next, has_more: hasMore, listing_revision: revision,
      } });
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const { offset, snapshot_id } = JSON.parse(String(init.body));
      if (offset === 0) return fetchMock.mock.calls.length === 1
        ? page([directory], 1, oldRevision, true)
        : freshPage.promise;
      if (offset === 1) return snapshot_id === oldRevision
        ? page([file], 2, oldRevision, true)
        : page([directory], 2, newRevision, false);
      return Response.json({ error: "directory changed; refresh to continue" }, { status: 409 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const options = directoryEntriesOptions(source, "");
    await client.fetchInfiniteQuery(options);
    const observer = new InfiniteQueryObserver(client, options);
    const unsubscribe = observer.subscribe(() => {});
    await observer.fetchNextPage();
    expect((await observer.fetchNextPage()).isFetchNextPageError).toBe(true);
    expect(observer.getCurrentResult().data?.pages).toHaveLength(2);

    const refreshed = refreshDirectoryEntries(client, source, "");
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
    expect(observer.getCurrentResult().data?.pages.map((item) => item?.entries)).toEqual([[directory]]);
    freshPage.resolve(page([file], 1, newRevision, true));
    await refreshed;
    expect(observer.getCurrentResult().data?.pages.map((item) => item?.entries)).toEqual([[file]]);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    await observer.fetchNextPage();
    expect(fetchMock.mock.calls.map(([, init]) => {
      const { offset, snapshot_id } = JSON.parse(String(init.body));
      return [offset, snapshot_id];
    })).toEqual([[0, undefined], [1, oldRevision], [2, oldRevision], [0, undefined], [1, newRevision]]);
    unsubscribe();
  });

  it.each([
    { recursive: true, entries: [file] },
    { recursive: false, entries: [{ ...file, path: "unrelated/file.md" }], next_offset: 1, has_more: false },
    { recursive: false, entries: [file], next_offset: 0, has_more: true },
  ])("does not expose entries for an invalid shallow page %#", async (page) => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ page: { ...page, path: source.rootPath } })));

    const root = await client.fetchInfiniteQuery(directoryEntriesOptions(source, ""));

    expect(root.pages).toEqual([null]);
  });

  it.each([
    () => Response.json({ error: "workspace file is not UTF-8 text\n" }, { status: 409 }),
    () => Response.json({
      page: {
        path: file.path,
        content: { text: "\0", encoding: "utf8", offset: 0, next_offset: 1, size: 1, has_more: false },
      },
    }),
    () => Response.json({
      page: {
        path: "other.txt",
        content: { text: "text", encoding: "utf8", offset: 0, next_offset: 4, size: 4, has_more: false },
      },
    }),
    () => Response.json({
      page: {
        path: file.path,
        content: {
          text: "a".repeat(65_537), encoding: "utf8", offset: 0, next_offset: 65_537, size: 65_537, has_more: false,
        },
      },
    }),
  ])("reports an unavailable preview for non-text or mismatched content %#", async (response) => {
    vi.stubGlobal("fetch", vi.fn(async () => response()));

    await expect(client.fetchQuery(directoryPreviewOptions(source, file.path))).resolves.toBeNull();
  });

  it("aborts the response body after headers when the preview observer is removed", async () => {
    let notifyRead = () => {};
    const reading = new Promise<void>((resolve) => { notifyRead = resolve; });
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => new Response(new ReadableStream({
      start(controller) {
        init.signal?.addEventListener("abort", () => controller.error(init.signal?.reason), { once: true });
      },
      pull: () => notifyRead(),
    }, { highWaterMark: 0 })));
    vi.stubGlobal("fetch", fetchMock);
    const observer = new QueryObserver(client, directoryPreviewOptions(source, file.path));
    const unsubscribe = observer.subscribe(() => {});
    await reading;
    const signal = fetchMock.mock.calls[0]?.[1].signal;

    unsubscribe();

    expect(signal?.aborted).toBe(true);
  });

  it("aborts directory metadata when the runtime source changes", async () => {
    const fetchMock = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
    }));
    vi.stubGlobal("fetch", fetchMock);
    const observer = new InfiniteQueryObserver(client, directoryEntriesOptions(source, ""));
    const unsubscribe = observer.subscribe(() => {});
    await vi.waitFor(() => { expect(fetchMock).toHaveBeenCalledTimes(1); });

    observer.setOptions(directoryEntriesOptions({ ...source, runtimeId: "other-runtime" }, ""));
    await vi.waitFor(() => { expect(fetchMock).toHaveBeenCalledTimes(2); });

    expect(fetchMock.mock.calls.map(([, init]) => [JSON.parse(String(init.body)).runtime_id, init.signal?.aborted]))
      .toEqual([["runtime-id", true], ["other-runtime", false]]);
    unsubscribe();
  });
});

it("selects the most recently seen online local runtime owned by this account and attached to this daemon", () => {
  const base = {
    id: "offline",
    daemon_id: "checks-daemon",
    workspace_id: source.workspaceId,
    owner_id: source.userId,
    runtime_mode: "local",
    provider: "codex",
    name: "Sample",
    status: "offline",
    last_seen_at: "2026-11-28T18:21:00Z",
    created_at: "2026-11-28T18:10:00Z",
    updated_at: "2026-11-28T18:20:00Z",
    device_info: "",
    launch_header: "",
    visibility: "private",
    metadata: {},
  } as const satisfies RuntimeDevice;
  const selected = { ...base, id: source.runtimeId, status: "online", last_seen_at: "2026-11-28T18:18:00Z" } as const;
  const candidates: RuntimeDevice[] = [
    base,
    { ...selected, id: "other-owner", owner_id: "other-user", visibility: "public" },
    { ...selected, id: "other-workspace", workspace_id: "other-workspace" },
    { ...selected, id: "other-daemon", daemon_id: "other-daemon" },
    { ...selected, id: "cloud", runtime_mode: "cloud" },
    { ...selected, id: "older", last_seen_at: "2026-11-28T18:17:00Z" },
    selected,
  ];

  const runtime = findProjectDirectoryRuntime(
    { workspaceId: source.workspaceId, userId: source.userId, daemonId: base.daemon_id },
    candidates,
  );

  expect(runtime?.id).toBe(source.runtimeId);
});
