// @vitest-environment node
import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/data/api";
import type { HandoffDestination, HandoffSelection } from "@/data/project-handoff";
import { directoryEntriesOptions } from "@/data/queries/project-directory";
import { createProjectHandoffStatusPolling } from "./project-handoff-status-polling";
import {
  beginProjectHandoff, canCompleteProjectHandoff, findUnfinishedProjectHandoff, projectHandoffKey, runProjectHandoff, useProjectHandoffAttempts,
} from "@/data/project-handoff-attempt";

vi.hoisted(() => { process.env.EXPO_PUBLIC_API_URL = "https://api.example.test"; });
vi.mock("@/data/workspace-store", () => ({ getCurrentSlug: () => "wrong-workspace" }));
const auth = vi.hoisted(() => ({ id: "user-1" }));
vi.mock("@/data/auth-store", () => ({ useAuthStore: { getState: () => ({ user: auth }) } }));

const uu = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const selection = {
  source: {
    workspaceId: uu(1), workspaceSlug: "ws", projectId: uu(2), resourceId: uu(3),
    runtimeId: uu(4), userId: "user-1", rootPath: "/test/source", chatSessionId: "active-chat",
  },
  fileId: uu(5), path: "docs/file.txt", directory: false, intent: "move",
} as const satisfies HandoffSelection;
const target = {
  projectId: uu(6), resourceId: uu(7), runtimeId: uu(8), rootPath: "/test/target",
  label: "Target", runtimeLabel: "Runtime", cancellable: true, sourceRuntimeId: selection.source.runtimeId,
} as const satisfies HandoffDestination;
const basePath = "/api/local-reviews/workspace-handoffs";
describe("project handoff coordinator on mobile", () => {
  const client = new QueryClient();
  beforeEach(() => { api.setToken("mock-token"); auth.id = "user-1"; });
  afterEach(() => {
    vi.useRealTimers();
    client.clear();
    api.setToken(null);
    useProjectHandoffAttempts.setState({}, true);
    vi.unstubAllGlobals();
  });

  it("honors a throttled file status read through reconnect, manual check and panel reopen", async () => {
    vi.useFakeTimers();
    const key = beginProjectHandoff(selection, target, "docs/copy.txt");
    const request = key ? useProjectHandoffAttempts.getState()[key]?.request : undefined;
    if (!key || !request) throw new TypeError("Expected a prepared file handoff");
    const now = Date.now();
    const times: number[] = [];
    const fetchMock = vi.fn<typeof fetch>(async () => {
      times.push(Date.now() - now);
      return Response.json({ id: request.id, state: "copied" });
    }).mockResolvedValueOnce(Response.json({ id: request.id, state: "receiving" }))
      .mockResolvedValueOnce(Response.json({}, { status: 429, headers: { "Retry-After": "7" } }));
    vi.stubGlobal("fetch", fetchMock);
    await runProjectHandoff(client, { key, action: "start" });
    const monitor = () => createProjectHandoffStatusPolling(
      (signal) => runProjectHandoff(client, { key, action: "status", signal }),
      () => useProjectHandoffAttempts.getState()[key]?.statusRetryAt,
    );
    const first = monitor();
    first.setForeground(true);
    first.setEnabled(true);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    first.setAvailability({ online: false, destination: "offline" }, true);
    first.setAvailability({ online: true, destination: "online" }, true);
    first.check();
    first.setForeground(false);

    const reopened = monitor();
    reopened.setForeground(true);
    reopened.setEnabled(true);
    reopened.check();
    await vi.advanceTimersByTimeAsync(6_999);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(times).toEqual([9_500]);
    expect(useProjectHandoffAttempts.getState()[key]?.receipt?.state).toBe("copied");
    expect(fetchMock.mock.calls.map(([url, init]) => [new URL(String(url)).pathname, init?.method ?? "GET"])).toEqual([
      [basePath, "POST"], [`${basePath}/${request.id}`, "GET"], [`${basePath}/${request.id}`, "GET"],
    ]);
    reopened.setForeground(false);
  });

  it("pins the compatible sender while reopening the attempt from the browsing scope", async () => {
    vi.stubGlobal("crypto", undefined);
    const alias = uu(19);
    const key = beginProjectHandoff(selection, { ...target, sourceRuntimeId: alias }, "docs/copy.txt");

    expect(key).toBe(projectHandoffKey(selection));
    const attempt = findUnfinishedProjectHandoff(useProjectHandoffAttempts.getState(), selection.source);
    expect(attempt?.request.source).toMatchObject({
      runtime_id: alias, project_resource_id: selection.source.resourceId, file_id: selection.fileId,
    });
    expect(beginProjectHandoff(selection, target, "docs/copy.txt")).toBeUndefined();
    if (!key || !attempt) throw new TypeError("Expected the original attempt");
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({
      id: attempt.request.id, state: "receiving",
    }));
    vi.stubGlobal("fetch", fetchMock);
    await runProjectHandoff(client, { key, action: "start" });

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toMatchObject({
      id: attempt.request.id, source: { runtime_id: alias },
    });
  });

  it("copies via coordinator and only completes Move after matching publication and an explicit request", async () => {
    const key = beginProjectHandoff(selection, target, "docs/copy.txt");
    if (!key) throw new TypeError("Expected a prepared moved file");
    const request = useProjectHandoffAttempts.getState()[key]?.request;
    if (!request) throw new TypeError("Expected the pinned handoff request");
    const destination = { ...selection.source, ...target };
    const from = directoryEntriesOptions(selection.source, "docs").queryKey;
    const to = directoryEntriesOptions(destination, "docs").queryKey;
    const sibling = directoryEntriesOptions(destination, "unrelated").queryKey;
    const listing = { pages: [{ entries: [] }, { entries: [] }], pageParams: [{ offset: 0 }, { offset: 1 }] };
    for (const key of [from, to, sibling]) client.setQueryData(key, listing);
    const fetchMock = vi.fn(async (url: string) => {
      const path = new URL(url).pathname;
      if (path === basePath) return Response.json({ id: request.id, state: "receiving" });
      if (path.endsWith("/complete-move")) return Response.json({ id: request.id, state: "moved" });
      return Response.json({ id: request.id, state: "copied" });
    });
    const exchanges: { path: string; method: string; body?: BodyInit | null }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const headers = new Headers(init.headers);
      expect(headers.get("Authorization")).toBe("Bearer mock-token");
      expect(headers.get("X-Workspace-ID")).toBe(selection.source.workspaceId);
      expect(headers.get("X-Workspace-Slug")).toBe("");
      const route = new URL(url);
      exchanges.push({ path: route.pathname + route.search, method: init.method ?? "GET", body: init.body });
      return fetchMock(url);
    });

    await runProjectHandoff(client, { key, action: "complete" });
    expect(exchanges).toHaveLength(0);
    await runProjectHandoff(client, { key, action: "start" });
    await runProjectHandoff(client, { key, action: "complete" });
    expect(exchanges).toHaveLength(1);
    await runProjectHandoff(client, { key, action: "status" });
    expect(exchanges).toHaveLength(2);
    await vi.waitFor(() => expect(client.getQueryState(to)?.isInvalidated).toBe(true));
    expect(client.getQueryState(from)?.isInvalidated).toBe(false);
    expect(client.getQueryState(sibling)?.isInvalidated).toBe(false);
    client.setQueryData(to, listing);
    await runProjectHandoff(client, { key, action: "complete" });
    await vi.waitFor(() => expect(client.getQueryState(from)?.isInvalidated).toBe(true));
    expect(client.getQueryState(to)?.isInvalidated).toBe(false);
    expect(client.getQueryState(sibling)?.isInvalidated).toBe(false);

    expect(exchanges).toEqual([
      { path: `${basePath}?intent=move`, method: "POST", body: JSON.stringify({
        id: request.id,
        source: { runtime_id: selection.source.runtimeId, path: selection.source.rootPath,
          file_id: selection.fileId, project_resource_id: selection.source.resourceId },
        destination: { runtime_id: target.runtimeId, path: target.rootPath,
          relative_path: "docs/copy.txt", project_resource_id: target.resourceId },
      }) },
      { path: `${basePath}/${request.id}`, method: "GET", body: undefined },
      { path: `${basePath}/${request.id}/complete-move`, method: "POST", body: undefined },
    ]);
    expect(useProjectHandoffAttempts.getState()[key]?.receipt?.state).toBe("moved");
  });

  it("refreshes both directories when the start request confirms a direct move", async () => {
    const key = beginProjectHandoff(selection, target, "docs/moved.txt");
    if (!key) throw new TypeError("Expected the original attempt");
    const request = useProjectHandoffAttempts.getState()[key]?.request;
    if (!request) throw new TypeError("Expected the pinned handoff request");
    const sourceKey = directoryEntriesOptions(selection.source, "docs").queryKey;
    const targetKey = directoryEntriesOptions({ ...selection.source, ...target }, "docs").queryKey;
    const unrelatedKey = directoryEntriesOptions({ ...selection.source, ...target }, "other").queryKey;
    for (const key of [sourceKey, targetKey, unrelatedKey]) {
      client.setQueryData(key, { pages: [{ entries: [] }], pageParams: [{ offset: 0 }] });
    }
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({ id: request.id, state: "moved" }));
    vi.stubGlobal("fetch", fetchMock);
    await runProjectHandoff(client, { key, action: "start" });
    await runProjectHandoff(client, { key, action: "complete" });

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(new URL(String(fetchMock.mock.calls[0]?.[0])).search).toBe("?intent=move");
    expect(useProjectHandoffAttempts.getState()[key]?.receipt?.state).toBe("moved");
    await vi.waitFor(() => {
      expect(client.getQueryState(sourceKey)?.isInvalidated).toBe(true);
      expect(client.getQueryState(targetKey)?.isInvalidated).toBe(true);
    });
    expect(client.getQueryState(unrelatedKey)?.isInvalidated).toBe(false);
  });

  it("reuses the original request when a first response is lost and never accepts an unrelated receipt", async () => {
    const key = beginProjectHandoff(selection, target, "copy.txt");
    if (!key) throw new TypeError("Expected a prepared request");
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => Response.json({
      id: uu(90), state: "copied",
    })).mockRejectedValueOnce(new Error("lost response"));
    vi.stubGlobal("fetch", fetchMock);

    await runProjectHandoff(client, { key, action: "start" });
    await runProjectHandoff(client, { key, action: "start" });
    await runProjectHandoff(client, { key, action: "complete" });

    expect(fetchMock.mock.calls.map(([, init]) => init.body)).toEqual([
      fetchMock.mock.calls[0]?.[1].body, fetchMock.mock.calls[0]?.[1].body,
    ]);
    expect(useProjectHandoffAttempts.getState()[key]?.problem).toBe("start_unconfirmed");
  });

  it("keeps a copy active through status failures and complete byte delivery until publication", async () => {
    const key = beginProjectHandoff(selection, target, "copy.txt");
    const request = key ? useProjectHandoffAttempts.getState()[key]?.request : undefined;
    if (!key || !request) throw new TypeError("Expected a prepared request");
    const receiving = { id: request.id, state: "receiving", progress: { received_bytes: 1, total_bytes: 2 } };
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => Response.json(receiving))
      .mockResolvedValueOnce(Response.json(receiving))
      .mockRejectedValueOnce(new TypeError("Network changed"))
      .mockResolvedValueOnce(Response.json({ id: request.id, state: "receiving" }))
      .mockResolvedValueOnce(Response.json({}, { status: 503 }))
      .mockResolvedValueOnce(Response.json(receiving))
      .mockResolvedValueOnce(Response.json({}, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ ...receiving, progress: { received_bytes: 2, total_bytes: 2 } }))
      .mockResolvedValueOnce(Response.json({ id: request.id, state: "copied" }));
    vi.stubGlobal("fetch", fetchMock);

    await runProjectHandoff(client, { key, action: "start" });
    for (let read = 0; read < 5; read++) {
      await runProjectHandoff(client, { key, action: "status" });
      expect(useProjectHandoffAttempts.getState()[key]).toMatchObject({ receipt: receiving, problem: undefined });
    }
    await runProjectHandoff(client, { key, action: "status" });
    expect(useProjectHandoffAttempts.getState()[key]?.receipt).toMatchObject({
      state: "receiving", progress: { received_bytes: 2, total_bytes: 2 },
    });
    expect(canCompleteProjectHandoff(useProjectHandoffAttempts.getState()[key])).toBe(false);
    await runProjectHandoff(client, { key, action: "status" });

    expect(canCompleteProjectHandoff(useProjectHandoffAttempts.getState()[key])).toBe(true);
    expect(useProjectHandoffAttempts.getState()[key]?.receipt?.progress).toBeUndefined();
    expect(fetchMock.mock.calls.map(([url, init]) => [new URL(url).pathname, init.method ?? "GET"])).toEqual([
      [basePath, "POST"], ...Array.from({ length: 7 }, () => [`${basePath}/${request.id}`, "GET"]),
    ]);
  });

  it("refreshes only the source when a confirmed copy is followed by unknown and moved receipts", async () => {
    const key = beginProjectHandoff(selection, target, "docs/copy.txt");
    const request = key ? useProjectHandoffAttempts.getState()[key]?.request : undefined;
    if (!key || !request) throw new TypeError("Expected a prepared move");
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(Response.json({ id: request.id, state: "copied" }))
      .mockResolvedValueOnce(Response.json({ id: request.id, state: "unknown" }))
      .mockResolvedValueOnce(Response.json({ id: request.id, state: "moved" })));

    const from = directoryEntriesOptions(selection.source, "docs").queryKey;
    const to = directoryEntriesOptions({ ...selection.source, ...target }, "docs").queryKey;
    const listing = { pages: [{ entries: [] }], pageParams: [{ offset: 0 }] };
    client.setQueryData(from, listing);
    client.setQueryData(to, listing);
    await runProjectHandoff(client, { key, action: "start" });
    await vi.waitFor(() => expect(client.getQueryState(to)?.isInvalidated).toBe(true));
    client.setQueryData(to, listing);
    await runProjectHandoff(client, { key, action: "complete" });
    expect(useProjectHandoffAttempts.getState()[key]?.receipt?.state).toBe("unknown");
    await runProjectHandoff(client, { key, action: "status" });

    expect(useProjectHandoffAttempts.getState()[key]?.receipt?.state).toBe("moved");
    await vi.waitFor(() => expect(client.getQueryState(from)?.isInvalidated).toBe(true));
    expect(client.getQueryState(to)?.isInvalidated).toBe(false);
  });

  it("preserves a verified copy with source retained when Move is explicitly refused", async () => {
    const key = beginProjectHandoff(selection, target, "copy.txt");
    const request = useProjectHandoffAttempts.getState()[projectHandoffKey(selection)]?.request;
    if (!key || !request) throw new TypeError("Expected a prepared move");
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url.endsWith("complete-move")
      ? Response.json({ id: request.id, state: "copied", error: "workspace_handoff_source_rejected" }, { status: 409 })
      : Response.json({ id: request.id, state: "copied" })));

    await runProjectHandoff(client, { key, action: "start" });
    await runProjectHandoff(client, { key, action: "complete" });

    const attempt = useProjectHandoffAttempts.getState()[key];
    if (!attempt) throw new TypeError("Expected the original move intent");
    expect(attempt.receipt).toEqual({ id: request.id, state: "copied", error: "workspace_handoff_source_rejected" });
    expect(canCompleteProjectHandoff(attempt)).toBe(false);
  });

  it("prepares directory Move without upload and waits for a separate Finish request", async () => {
    const folder = { ...selection, directory: true } as const;
    const copy = { ...folder, intent: "copy" } as const;
    const key = beginProjectHandoff(folder, target, "folder-copy");
    const copyKey = beginProjectHandoff(copy, target, "folder-copy");
    const attempt = key ? useProjectHandoffAttempts.getState()[key] : undefined;
    if (!key || !copyKey || !attempt) throw new TypeError("Expected registered folder selections");
    const { id } = attempt.request;
    const fetchMock = vi.fn(async (url: string, _init: RequestInit) => Response.json({
      id, state: url.endsWith("complete-move") ? "moved" : "copied",
    }));
    vi.stubGlobal("fetch", fetchMock);

    await runProjectHandoff(client, { key, action: "complete" });
    expect(fetchMock).not.toHaveBeenCalled();
    await runProjectHandoff(client, { key, action: "start" });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1].body))).toEqual({
      id,
      prepare_folder_move: true,
      source: { runtime_id: selection.source.runtimeId, path: selection.source.rootPath,
        file_id: selection.fileId, project_resource_id: selection.source.resourceId },
      destination: { runtime_id: target.runtimeId, path: target.rootPath, relative_path: "folder-copy",
        project_resource_id: target.resourceId },
    });
    expect(useProjectHandoffAttempts.getState()[copyKey]?.request.prepare_folder_move).toBeUndefined();
    await runProjectHandoff(client, { key, action: "complete" });
    expect(fetchMock.mock.calls[1]?.[0]).toBe(`https://api.example.test${basePath}/${id}/complete-move`);
    expect(useProjectHandoffAttempts.getState()[key]?.receipt?.state).toBe("moved");
  });

  it("pauses a pending status read, prevents account rebinding, and cancels with the original ID", async () => {
    const key = beginProjectHandoff(selection, target, "copy.txt");
    const request = useProjectHandoffAttempts.getState()[projectHandoffKey(selection)]?.request;
    if (!key || !request) throw new TypeError("Expected a prepared move");
    const fetchMock = vi.fn((url: string, init: RequestInit) => {
      if (init.method === undefined) return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      });
      return Promise.resolve(Response.json({ id: request.id, state: init.method === "DELETE" ? "canceled" : "receiving" }));
    });
    vi.stubGlobal("fetch", fetchMock);
    await runProjectHandoff(client, { key, action: "start" });

    const controller = new AbortController();
    const checking = runProjectHandoff(client, { key, action: "status", signal: controller.signal });
    controller.abort();
    await checking;
    expect(useProjectHandoffAttempts.getState()[key]?.receipt?.state).toBe("receiving");
    expect(findUnfinishedProjectHandoff(useProjectHandoffAttempts.getState(), selection.source)?.request.id)
      .toBe(request.id);
    expect(findUnfinishedProjectHandoff(useProjectHandoffAttempts.getState(), { ...selection.source, chatSessionId: "other-chat" }))
      .toBeUndefined();
    auth.id = "other-user";
    await runProjectHandoff(client, { key, action: "cancel" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    auth.id = "user-1";

    await runProjectHandoff(client, { key, action: "cancel" });
    const [url, init] = fetchMock.mock.lastCall ?? [];
    expect(new URL(url ?? "https://invalid.test").pathname).toBe(`${basePath}/${request.id}`);
    expect(init?.method).toBe("DELETE");
    expect(useProjectHandoffAttempts.getState()[key]?.receipt?.state).toBe("canceled");
  });

  it("cancels the active copy while a status request is waiting for the runtime", async () => {
    const key = beginProjectHandoff({ ...selection, intent: "copy" }, target, "copy.txt");
    const request = key && useProjectHandoffAttempts.getState()[key]?.request;
    if (!key || !request) throw new TypeError("Expected a prepared copy");
    const stale = Promise.withResolvers<Response>();
    const fetchMock = vi.fn((_: string, init: RequestInit) =>
      init.method === undefined ? stale.promise :
        Promise.resolve(Response.json({ id: request.id, state: init.method === "DELETE" ? "canceled" : "receiving" })));
    vi.stubGlobal("fetch", fetchMock);
    await runProjectHandoff(client, { key, action: "start" });

    const checking = runProjectHandoff(client, { key, action: "status" });
    await runProjectHandoff(client, { key, action: "cancel" });
    expect(useProjectHandoffAttempts.getState()[key]?.receipt?.state).toBe("canceled");
    stale.resolve(Response.json({ id: request.id, state: "receiving" }));
    await checking;

    expect(useProjectHandoffAttempts.getState()[key]).toMatchObject({ receipt: { state: "canceled" }, pending: undefined });
    expect(fetchMock.mock.calls.map(([url, init]) => [new URL(url).pathname, init.method ?? "GET"])).toEqual([
      [basePath, "POST"], [`${basePath}/${request.id}`, "GET"], [`${basePath}/${request.id}`, "DELETE"],
    ]);
  });
});
