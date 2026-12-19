// @vitest-environment node
import { InfiniteQueryObserver, QueryClient } from "@tanstack/react-query";
import type { WorkspaceFileOperation } from "@multica/core/types/workspace-file-operation";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/data/api";
import type { ProjectDirectorySource } from "@/data/project-directory";
import { directoryEntriesOptions, directoryTrashOptions } from "@/data/queries/project-directory";
import { runtimeListOptions } from "@/data/queries/runtimes";
import { executeProjectFileOperation, pendingProjectFileOperationOptions, projectFileCapabilitiesOptions } from "./project-file-operation";

const storage = vi.hoisted(() => {
  process.env.EXPO_PUBLIC_API_URL = "https://api.example.test";
  return new Map<string, string>();
});
vi.mock("expo-secure-store", () => ({
  getItemAsync: async (key: string) => storage.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => { storage.set(key, value); },
  deleteItemAsync: async (key: string) => { storage.delete(key); },
}));
vi.mock("@/data/auth-store", () => ({ useAuthStore: { getState: () => ({ user: { id: "owner-1" } }) } }));
vi.mock("@/data/workspace-store", () => ({ getCurrentSlug: () => "other-workspace", getCurrentWorkspaceId: () => null }));

const source = {
  workspaceId: "workspace-1",
  workspaceSlug: "sample-project",
  userId: "owner-1",
  projectId: "project-1",
  resourceId: "resource-1",
  runtimeId: "runtime-1",
  rootPath: "/fixture/project",
} as const satisfies ProjectDirectorySource;
const fileId = "42bb8edb-72ed-41df-ae33-b744e9791b2d";
const folderId = "736449c7-803c-4fe9-9223-ff719b4b0438";
const directoryId = "a".repeat(64);
const emptyFile = { kind: "create_file", path: "docs/example.txt" } as const;

const receiptBase = { kind: "file_operation", directory_id: directoryId, operation_id: "server-op", directory_revision: 7 } as const;

describe("native file operations on an authorized registered project directory", () => {
  const client = new QueryClient();
  beforeEach(() => api.setToken("mock-human-token"));
  afterEach(() => {
    client.clear();
    storage.clear();
    api.setToken(null);
    vi.unstubAllGlobals();
  });

  it("validates file change receipts without browser Web Crypto globals", async () => {
    vi.stubGlobal("crypto", undefined);
    const moves = [
      { kind: "create_directory", path: "docs" },
      emptyFile,
      { kind: "move", path: "docs/example.txt", destination: "example.txt", expected_file_id: fileId },
      { kind: "trash", path: "docs", expected_file_id: folderId },
    ] as const satisfies readonly WorkspaceFileOperation[];
    const observed: { action: string; command_id?: string; file_operation?: WorkspaceFileOperation }[] = [];
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const headers = new Headers(init.headers);
      const command = JSON.parse(String(init.body));
      expect(headers.get("Authorization")).toBe("Bearer mock-human-token");
      expect(headers.get("X-Workspace-ID")).toBe(source.workspaceId);
      expect(headers.get("X-Workspace-Slug")).toBe("");
      expect(command).toMatchObject({
        scope: "directory", project_resource_id: source.resourceId, runtime_id: source.runtimeId, path: source.rootPath,
      });
      observed.push(command);
      const trashId = observed[3]?.command_id;
      if (command.action === "workspace_trash") return Response.json({ page: {
        kind: "workspace_trash", path: source.rootPath, next_offset: 1, has_more: false,
        items: [{ path: "docs", recovery_id: trashId, directory: true }],
      } });
      expect(storage.size).toBe(1);
      const variants = [
        { operation: "create_directory", path: "docs", file_id: folderId, directory: true },
        { operation: "create_file", path: "docs/example.txt", file_id: fileId, directory: false },
        { operation: "move", path: "docs/example.txt", destination: "example.txt", file_id: fileId, directory: false },
        { operation: "trash", path: "docs", recovery_id: trashId, file_id: folderId, directory: true },
        undefined,
        { operation: "restore", path: "docs", recovery_id: trashId, file_id: folderId, directory: true },
      ];
      return Response.json({ page: { ...receiptBase, ...variants[observed.length - 1], command_id: command.command_id } });
    });
    vi.stubGlobal("fetch", fetchMock);

    for (const operation of moves) {
      await expect(executeProjectFileOperation(client, source, operation)).resolves.toBe("applied");
    }
    const trash = await client.fetchInfiniteQuery(directoryTrashOptions(source));
    const trashed = trash.pages[0]?.items[0];
    if (!trashed) throw new TypeError("Expected a recoverable folder in Trash");
    const restore = { kind: "restore", path: trashed.path, recovery_id: trashed.recovery_id } as const;
    await expect(executeProjectFileOperation(client, source, restore)).resolves.toBe("applied");

    expect(observed.map(({ action, file_operation }) => [action, file_operation])).toEqual([
      ...moves.map((operation) => ["file_operation", operation]),
      ["workspace_trash", undefined],
      ["file_operation", restore],
    ]);
    expect(new Set(observed.filter(({ action }) => action === "file_operation").map(({ command_id }) => command_id)).size).toBe(5);
    expect(storage.size).toBe(0);
  });

  it("loads only the first Trash page with the new recovery receipt when the sheet reopens", async () => {
    const path = "docs/example.txt";
    const options = { ...directoryTrashOptions(source), staleTime: Infinity };
    const page = (recoveryId: string) => ({
      kind: "workspace_trash" as const, path: source.rootPath, next_offset: 1, has_more: true,
      items: [{ path, recovery_id: recoveryId, directory: false, actor_id: source.userId }],
    });
    client.setQueryData(options.queryKey, { pages: [page("restored-entry"), page("deep-entry")], pageParams: [0, 1] });
    const reads: number[] = [];
    let recoveryId: string;
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const command = JSON.parse(String(init.body));
      if (command.action === "workspace_trash") {
        reads.push(command.offset);
        return Response.json({ page: page(recoveryId) });
      }
      recoveryId = command.command_id;
      return Response.json({ page: {
        ...receiptBase, command_id: command.command_id, operation: "trash", path,
        recovery_id: recoveryId, file_id: fileId, directory: false,
      } });
    });
    vi.stubGlobal("fetch", fetchMock);
    await expect(executeProjectFileOperation(client, source, { kind: "trash", path, expected_file_id: fileId })).resolves.toBe("applied");
    await vi.waitFor(() => expect(client.getQueryState(options.queryKey)?.isInvalidated).toBe(true));
    expect(reads).toEqual([]);

    const opened = new InfiniteQueryObserver(client, options);
    const subscription = opened.subscribe(() => {});
    try {
      await vi.waitFor(() => {
        expect(opened.getCurrentResult().data?.pages[0]?.items[0]?.recovery_id).toBe(recoveryId);
      });
      expect(reads).toEqual([0]);
      expect(opened.getCurrentResult().data?.pages).toHaveLength(1);
    } finally {
      subscription();
    }
  });

  it("reconciles an unconfirmed operation after browsing switches to the same daemon", async () => {
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const { command_id } = JSON.parse(String(init.body));
      return Response.json({ page: {
        ...receiptBase, command_id, operation: "create_file", path: emptyFile.path,
        file_id: fileId, directory: false,
      } });
    }).mockRejectedValueOnce(new Error("connection lost"));
    vi.stubGlobal("fetch", fetchMock);

    await expect(executeProjectFileOperation(client, source, emptyFile)).resolves.toBe("unconfirmed");
    const reentered = new QueryClient();
    const saved = await reentered.fetchQuery(pendingProjectFileOperationOptions(source));
    expect(saved?.operation).toEqual(emptyFile);
    const changed = { ...source, runtimeId: "other-runtime" };
    await expect(executeProjectFileOperation(reentered, changed)).resolves.toBe("blocked");
    const runtimesKey = runtimeListOptions(source.workspaceId).queryKey;
    const runtime = {
      id: source.runtimeId, daemon_id: "same-daemon", runtime_mode: "local", status: "offline",
      workspace_id: source.workspaceId, owner_id: source.userId,
    };
    reentered.setQueryData<unknown>(runtimesKey, [runtime, { ...runtime, id: changed.runtimeId, daemon_id: "different-daemon" }]);
    await expect(executeProjectFileOperation(reentered, changed)).resolves.toBe("blocked");
    reentered.setQueryData<unknown>(runtimesKey, [runtime, { ...runtime, id: changed.runtimeId, status: "online" }]);
    await expect(executeProjectFileOperation(reentered, changed, { kind: "create_file", path: "other.txt" })).resolves.toBe("blocked");
    await expect(executeProjectFileOperation(reentered, changed)).resolves.toBe("applied");

    const bodies = fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init.body)));
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toEqual(bodies[1]);
    expect(storage.size).toBe(0);
    reentered.clear();
  });

  it("does not settle a mismatched success receipt or send an operation missing a stable file ID", async () => {
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => Response.json({ page: {
      ...receiptBase, command_id: JSON.parse(String(init.body)).command_id,
      operation: "trash", path: "example.txt", file_id: folderId, directory: false, recovery_id: "invalid",
    } }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(executeProjectFileOperation(client, source, { kind: "trash", path: "example.txt" })).resolves.toBe("blocked");
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(executeProjectFileOperation(client, source, { kind: "trash", path: "example.txt", expected_file_id: fileId }))
      .resolves.toBe("unconfirmed");
    expect(storage.size).toBe(1);
  });

  it.each([undefined, "future_reason"])("settles a definite refusal with an absent or unknown reason (%s)", async (reason) => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(
      { code: "workspace_file_operation_rejected", reason }, { status: 409 },
    )));

    await expect(executeProjectFileOperation(client, source, emptyFile)).resolves.toBe("rejected");

    expect(storage.size).toBe(0);
  });

  it("settles a restore conflict and identifies the occupied original path", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(
      { code: "workspace_file_operation_rejected", reason: "destination_exists" }, { status: 409 },
    )));

    await expect(executeProjectFileOperation(client, source, {
      kind: "restore", path: "example.txt", recovery_id: "trash-receipt",
    })).resolves.toBe("restore_path_occupied");
    expect(storage.size).toBe(0);
  });

  it("dispatches one concurrent command and refreshes only affected directory projections", async () => {
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => Response.json({ page: {
      ...receiptBase, command_id: JSON.parse(String(init.body)).command_id,
      operation: "create_file", path: emptyFile.path, file_id: fileId, directory: false,
    } }));
    vi.stubGlobal("fetch", fetchMock);
    client.setQueryData<unknown>(runtimeListOptions(source.workspaceId).queryKey, [
      { id: source.runtimeId, daemon_id: "host", owner_id: source.userId },
      { id: "alias-runtime", daemon_id: "host", owner_id: source.userId },
      { id: "another-runtime", daemon_id: "other-host", owner_id: source.userId },
    ]);
    const viewKeys = [
      directoryEntriesOptions(source, "docs").queryKey,
      directoryEntriesOptions({ ...source, chatSessionId: "linked-chat" }, "").queryKey,
      directoryEntriesOptions({ ...source, runtimeId: "alias-runtime", resourceId: "alias", rootPath: source.rootPath + "/docs" }, "").queryKey,
    ];
    const listing = { pages: [{ entries: [] }, { entries: [] }], pageParams: [{ offset: 0 }, { offset: 1 }] };
    for (const key of viewKeys) client.setQueryData(key, listing);
    const unaffected = [
      directoryEntriesOptions(source, "docs-archive").queryKey,
      directoryEntriesOptions({ ...source, runtimeId: "another-runtime" }, "").queryKey,
      directoryEntriesOptions({ ...source, userId: "another-account" }, "docs").queryKey,
    ];
    for (const key of unaffected) client.setQueryData(key, listing);

    const outcomes = await Promise.all([
      executeProjectFileOperation(client, source, emptyFile),
      executeProjectFileOperation(client, source, emptyFile),
    ]);

    expect(outcomes).toEqual(["applied", "blocked"]);
    expect(fetchMock).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(viewKeys.every((key) => client.getQueryState(key)?.isInvalidated)).toBe(true));
    for (const key of viewKeys) expect(client.getQueryData(key)).toEqual({ pages: [{ entries: [] }], pageParams: [{ offset: 0 }] });
    for (const key of unaffected) {
      expect(client.getQueryData(key)).toBe(listing);
      expect(client.getQueryState(key)?.isInvalidated).toBe(false);
    }
  });

  it("treats absent server and directory operation capability as read-only metadata", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url.endsWith("/api/config") ? Response.json({}) :
      Response.json({ page: {
        path: source.rootPath, recursive: false, entries: [{ path: "example.txt", directory: false, size: 0 }],
        next_offset: 1, has_more: false,
      } })));

    const projection = await client.fetchInfiniteQuery(directoryEntriesOptions(source, ""));
    const capabilities = await client.fetchQuery(projectFileCapabilitiesOptions(source));

    expect(projection.pages[0]?.operationsSupported).toBeUndefined();
    expect(capabilities.workspace_file_operations_supported).toBeUndefined();
  });
});
