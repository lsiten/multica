import { act, cleanup, renderHook } from "@testing-library/react";
import { focusManager, onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ApiError, api } from "@multica/core/api";
import { runtimeKeys } from "@multica/core/runtimes/queries";
import { useGitHandoffAttemptStore, useWorkspaceHandoffAttemptStore } from "@multica/core/chat";
import type { WorkspaceHandoffRequest } from "@multica/core/types/workspace-handoff";
import type { WorkspaceGitHandoffRequest } from "@multica/core/types/workspace-git-handoff";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useGitHandoff } from "./use-git-handoff";
import { useWorkspaceHandoff } from "./use-workspace-handoff";

vi.mock("@multica/core/api", async (real) => ({
  ...await real<typeof import("@multica/core/api")>(),
  api: {
    startWorkspaceHandoff: vi.fn(),
    startWorkspaceGitHandoff: vi.fn(),
    getWorkspaceHandoff: vi.fn(),
    getWorkspaceGitHandoff: vi.fn(),
    completeWorkspaceHandoffMove: vi.fn(),
    listRuntimes: vi.fn(),
  },
}));

const workspace = "workspace";
const id = "5aac2b7d-f6e7-4abc-9978-14349957ece2";
const origin = { runtime_id: "runtime-1", project_resource_id: "resource-1", path: "/source" };
const destination = { runtime_id: "runtime-2", project_resource_id: "resource-2", path: "/destination" };
const fileRequest: WorkspaceHandoffRequest = {
  id, source: { ...origin, file_id: "file" }, destination: { ...destination, relative_path: "target.txt" },
};
const gitRequest: WorkspaceGitHandoffRequest = {
  id, source: { ...origin, repository_resource_id: "source-repo" },
  destination: { ...destination, repository_resource_id: "destination-repo" },
  head_oid: "a".repeat(40), base_oid: "b".repeat(40),
};
const receiving = { id, state: "receiving", progress: { received_bytes: 1024, total_bytes: 4096 } } as const;
const copied = { id, state: "copied", isolated_ref: `refs/multica/handoffs/${id}` } as const;
const pending = new ApiError("Temporarily unavailable", 503, "Service Unavailable");
const denied = new ApiError("Forbidden", 403, "Forbidden");

function openAttempt(kind: "file" | "git", intent: "copy" | "move" = "copy", startState: "receiving" | "copied" = "receiving", finalize = false) {
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
  const wrapper = ({ children }: { readonly children: ReactNode }) =>
    <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const view = renderHook(({ open }: { open: boolean }) => ({
    file: useWorkspaceHandoff(workspace, open && kind === "file", { intent, scope: "test-workspace-handoff", sourcePath: "source.txt" }),
    git: useGitHandoff(workspace, open && kind === "git", "test-git-handoff"),
  }), { wrapper, initialProps: { open: true } });
  const start = kind === "file" ? vi.mocked(api.startWorkspaceHandoff) : vi.mocked(api.startWorkspaceGitHandoff);
  const get = kind === "file" ? vi.mocked(api.getWorkspaceHandoff) : vi.mocked(api.getWorkspaceGitHandoff);
  start.mockResolvedValue(startState === "copied" ? { id, state: "copied" } : receiving);
  act(() => {
    if (kind === "file") view.result.current.file.submit(fileRequest, true, finalize);
    else view.result.current.git.submit(gitRequest);
  });
  return { client, start, get, view };
}

function cacheMoveDirectories(client: QueryClient) {
  const listing = (endpoint: typeof origin | typeof destination) => [
    "chat-workspace-files", workspace, "account", "chat", `resource:${endpoint.project_resource_id}`, endpoint.path, endpoint.runtime_id,
  ] as const;
  const sourceListing = listing(origin);
  const destinationListing = listing(destination);
  const sourceTrash = ["workspace-file-trash", workspace, "source"] as const;
  client.setQueryDefaults(sourceTrash, { meta: { workspaceDirectory: origin } });
  client.setQueryData(sourceTrash, {
    pages: [{ kind: "workspace_trash", path: origin.path, items: [], next_offset: 0, has_more: false }],
    pageParams: [0],
  });
  for (const key of [sourceListing, destinationListing]) {
    client.setQueryData(key, { pages: [{ entries: [] }], pageParams: [{ offset: 0 }] });
  }
  return { sourceListing, destinationListing, sourceTrash };
}

it("refreshes the source and its Trash when a move completes after the panel unmounts", async () => {
  const { client, view } = openAttempt("file", "move", "copied");
  const finish = Promise.withResolvers<{ id: string; state: "moved" }>();
  vi.mocked(api.completeWorkspaceHandoffMove).mockReturnValueOnce(finish.promise);
  await advance(1);
  const { sourceListing, destinationListing, sourceTrash } = cacheMoveDirectories(client);
  act(() => view.result.current.file.finishMove());
  await advance(1);
  view.unmount();
  await act(async () => finish.resolve({ id, state: "moved" }));
  await advance(1);

  expect(client.getQueryState(sourceListing)?.isInvalidated).toBe(true);
  expect(client.getQueryState(sourceTrash)?.isInvalidated).toBe(true);
  expect(client.getQueryState(destinationListing)?.isInvalidated).toBe(false);
});

it("keeps the confirmed copy when an unknown finish receipt is followed by a confirmed move", async () => {
  const { client, view } = openAttempt("file", "move", "copied");
  vi.mocked(api.completeWorkspaceHandoffMove).mockResolvedValueOnce({ id, state: "unknown" });
  await advance(1);
  const { sourceListing, destinationListing, sourceTrash } = cacheMoveDirectories(client);
  act(() => view.result.current.file.finishMove());
  await advance(1);
  expect(view.result.current.file.sourceUnknown).toBe(true);

  vi.mocked(api.getWorkspaceHandoff).mockResolvedValueOnce({ id, state: "moved" });
  act(() => view.result.current.file.checkStatus());
  await advance(1);

  expect(view.result.current.file.state).toBe("moved");
  expect(client.getQueryState(sourceListing)?.isInvalidated).toBe(true);
  expect(client.getQueryState(sourceTrash)?.isInvalidated).toBe(true);
  expect(client.getQueryState(destinationListing)?.isInvalidated).toBe(false);
});

it.each(["before", "after"] as const)("looks up the original move when the lost response settles %s reconnect and the destination stays offline", async (responseTiming) => {
  const { client, start, get, view } = openAttempt("file", "move", "copied");
  const finish = Promise.withResolvers<never>();
  vi.mocked(api.completeWorkspaceHandoffMove).mockReturnValueOnce(finish.promise);
  await advance(1);
  expect(view.result.current.file.state).toBe("copied");
  const { sourceListing, destinationListing, sourceTrash } = cacheMoveDirectories(client);
  act(() => view.result.current.file.finishMove());
  await advance(1);
  act(() => {
    onlineManager.setOnline(false);
    client.setQueryData(runtimeKeys.list(workspace), [{ id: destination.runtime_id, status: "offline" }]);
  });
  await advance(1);
  if (responseTiming === "before") {
    act(() => finish.reject(new TypeError("connection lost")));
    await advance(1);
    expect(view.result.current.file.sourceUnknown).toBe(true);
  }
  expect(get).not.toHaveBeenCalled();

  vi.mocked(api.getWorkspaceHandoff).mockResolvedValue({ id, state: "moved" });
  act(() => onlineManager.setOnline(true));
  if (responseTiming === "after") {
    await advance(1);
    expect(get).not.toHaveBeenCalled();
    act(() => finish.reject(new TypeError("connection lost")));
  }
  await advance(30_000);
  expect(view.result.current.file.state).toBe("moved");
  expect(client.getQueryState(sourceListing)?.isInvalidated).toBe(true);
  expect(client.getQueryState(sourceTrash)?.isInvalidated).toBe(true);
  expect(client.getQueryState(destinationListing)?.isInvalidated).toBe(false);
  expect(get).toHaveBeenCalledExactlyOnceWith(workspace, id, expect.any(AbortSignal));
  expect(api.completeWorkspaceHandoffMove).toHaveBeenCalledExactlyOnceWith(workspace, id);
  expect(start).toHaveBeenCalledOnce();
});

async function advance(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

beforeEach(() => {
  useGitHandoffAttemptStore.setState({}, true);
  useWorkspaceHandoffAttemptStore.setState({}, true);
  vi.useFakeTimers();
});
afterEach(() => {
  cleanup();
  focusManager.setFocused(undefined);
  onlineManager.setOnline(true);
  vi.resetAllMocks();
  vi.useRealTimers();
});

it.each(["file", "git"] as const)("%s ignores failures separated by successful receipts", async (kind) => {
  const { start, get, view } = openAttempt(kind);
  get.mockRejectedValueOnce(pending).mockResolvedValueOnce(receiving)
    .mockRejectedValueOnce(pending).mockResolvedValueOnce(receiving)
    .mockRejectedValueOnce(pending).mockResolvedValueOnce(copied);

  await advance(1);
  for (let step = 0; step < 12; step++) await advance(5000);

  expect(view.result.current[kind].state).toBe("copied");
  expect(get.mock.calls.map(([ws, key]) => [ws, key])).toEqual(Array.from({ length: 6 }, () => [workspace, id]));
  expect(start).toHaveBeenCalledOnce();
});

it.each(["file", "git"] as const)("%s keeps checking past thirty advancing receipts and stops after consecutive idle reads", async (kind) => {
  const { get, view } = openAttempt(kind);
  let receivedBytes = receiving.progress.received_bytes;
  get.mockImplementation(async () => ({
    ...receiving,
    progress: { ...receiving.progress, received_bytes: ++receivedBytes },
  }));
  await advance(1);
  for (let step = 0; step < 35; step++) await advance(5000);
  const advancingReads = get.mock.calls.length;
  expect(advancingReads).toBeGreaterThan(30);
  expect(view.result.current[kind].state).toBe("receiving");

  let includeProgress = false;
  get.mockImplementation(async () => {
    includeProgress = !includeProgress;
    return { ...receiving, progress: includeProgress ? { ...receiving.progress, received_bytes: receivedBytes } : undefined };
  });
  for (let step = 0; step < 34; step++) await advance(5000);
  expect(view.result.current[kind].state).toBe("unknown");
  expect(get).toHaveBeenCalledTimes(advancingReads + 30);
});

it.each(["file", "git"] as const)("%s checks the same receipt once when its destination comes back after the idle limit", async (kind) => {
  const { client, get, view } = openAttempt(kind);
  const publishPresence = (status: "online" | "offline", unrelated: "online" | "offline" = "online") =>
    act(() => { client.setQueryData(runtimeKeys.list(workspace), [
      { id: destination.runtime_id, status },
      { id: "other-runtime", status: unrelated },
    ]); });
  publishPresence("offline");
  get.mockResolvedValue(receiving);
  await advance(1);
  await advance(30_000);
  expect(get).not.toHaveBeenCalled();

  publishPresence("online");
  await advance(1);
  expect(get).toHaveBeenCalledOnce();
  for (let i = 0; i < 32; i++) await advance(5000);
  expect(view.result.current[kind].state).toBe("unknown");
  const previousReads = get.mock.calls.length;

  publishPresence("offline", "offline");
  publishPresence("offline", "online");
  await advance(30_000);
  expect(get).toHaveBeenCalledTimes(previousReads);

  get.mockResolvedValue(copied);
  publishPresence("online");
  await advance(1);
  expect(get).toHaveBeenCalledTimes(previousReads + 1);
  expect(get).toHaveBeenLastCalledWith(workspace, id, expect.any(AbortSignal));
  expect(view.result.current[kind].state).toBe("copied");
  publishPresence("offline");
  publishPresence("online");
  await advance(30_000);
  expect(get).toHaveBeenCalledTimes(previousReads + 1);
  expect(api.listRuntimes).not.toHaveBeenCalled();
});

it.each(["file", "git"] as const)("%s pauses when the client goes offline and checks the original receipt on reconnect", async (kind) => {
  const { client, start, get, view } = openAttempt(kind);
  get.mockResolvedValue(receiving);
  await advance(1);
  await act(async () => { onlineManager.setOnline(false); });
  await advance(30_000);
  expect(get).not.toHaveBeenCalled();

  get.mockRejectedValue(pending);
  await act(async () => { onlineManager.setOnline(true); });
  await advance(30_000);
  expect(view.result.current[kind].state).toBe("unknown");
  const failures = get.mock.calls.length;
  expect(failures).toBeGreaterThan(0);

  await act(async () => { onlineManager.setOnline(false); });
  get.mockResolvedValue(copied);
  act(() => { client.setQueryData(runtimeKeys.list(workspace), [{ id: destination.runtime_id, status: "offline" }]); });
  await act(async () => { onlineManager.setOnline(true); });
  await advance(30_000);
  expect(get).toHaveBeenCalledTimes(failures + 1);
  expect(view.result.current[kind].state).toBe("copied");
  act(() => { client.setQueryData(runtimeKeys.list(workspace), [{ id: destination.runtime_id, status: "online" }]); });
  await advance(30_000);
  expect(view.result.current[kind].state).toBe("copied");
  expect(get).toHaveBeenCalledTimes(failures + 1);
  expect(get).toHaveBeenLastCalledWith(workspace, id, expect.any(AbortSignal));
  expect(start).toHaveBeenCalledOnce();
});

it.each([
  { kind: "file", resume: "reopen" },
  { kind: "git", resume: "reopen" },
  { kind: "file", resume: "offline destination" },
  { kind: "git", resume: "offline destination" },
  { kind: "file", resume: "closed during the wait" },
] as const)("$kind honors a status retry deadline after $resume", async ({ kind, resume }) => {
  const { client, start, get, view } = openAttempt(kind);
  let firstReadAt = 0;
  const limited = new ApiError("Throttled", 429, "Too Many Requests", undefined, 7_000);
  get.mockImplementationOnce(async () => {
    firstReadAt = Date.now();
    throw limited;
  }).mockResolvedValue(copied);
  await advance(1);
  await advance(1_000);
  expect(get).toHaveBeenCalledOnce();

  if (resume === "closed during the wait") {
    view.rerender({ open: false });
    await advance(30_000);
    expect(get).toHaveBeenCalledOnce();
    view.rerender({ open: true });
    await advance(5);
    expect(get).toHaveBeenCalledTimes(2);
    expect(view.result.current[kind].state).toBe("copied");
    expect(start).toHaveBeenCalledOnce();
    return;
  }

  if (resume === "reopen") {
    view.rerender({ open: false });
    await advance(100);
    view.rerender({ open: true });
    act(() => {
      if (kind === "file") view.result.current.file.checkStatus();
      else view.result.current.git.check();
    });
  } else {
    act(() => {
      onlineManager.setOnline(false);
      client.setQueryData(runtimeKeys.list(workspace), [{ id: destination.runtime_id, status: "offline" }]);
    });
    await advance(100);
    act(() => onlineManager.setOnline(true));
  }
  await advance(firstReadAt + 7_000 - Date.now() - 1);
  expect(get).toHaveBeenCalledOnce();
  expect(view.result.current[kind].state).toBe("receiving");
  await advance(5);
  expect(view.result.current[kind].state).toBe("copied");
  await advance(30_000);
  expect(get.mock.calls.map(([ws, key]) => [ws, key])).toEqual([[workspace, id], [workspace, id]]);
  expect(start).toHaveBeenCalledOnce();
});

it.each([
  { kind: "file", pause: "dialog" },
  { kind: "git", pause: "dialog" },
  { kind: "file", pause: "connection" },
  { kind: "git", pause: "connection" },
] as const)("$kind aborts an offline-destination recovery read when it loses $pause", async ({ kind, pause }) => {
  const { client, get, view } = openAttempt(kind);
  const statusRead = Promise.withResolvers<typeof copied>();
  get.mockReturnValueOnce(statusRead.promise);
  await advance(1);
  act(() => {
    onlineManager.setOnline(false);
    client.setQueryData(runtimeKeys.list(workspace), [{ id: destination.runtime_id, status: "offline" }]);
  });
  act(() => onlineManager.setOnline(true));
  await advance(1);
  expect(get).toHaveBeenCalledOnce();
  const signal = get.mock.calls[0]?.[2];
  expect(signal?.aborted).toBe(false);

  if (pause === "dialog") view.rerender({ open: false });
  else act(() => onlineManager.setOnline(false));
  expect(signal?.aborted).toBe(true);
  await act(async () => statusRead.resolve(copied));
  await advance(30_000);
  expect(get).toHaveBeenCalledOnce();
});

it.each(["file", "git"] as const)("%s does not retry a failed reconnect check while the destination is offline", async (kind) => {
  const { client, start, get } = openAttempt(kind);
  get.mockRejectedValue(pending);
  await advance(1);
  act(() => {
    onlineManager.setOnline(false);
    client.setQueryData(runtimeKeys.list(workspace), [{ id: destination.runtime_id, status: "offline" }]);
  });
  act(() => onlineManager.setOnline(true));
  await advance(30_000);
  expect(get).toHaveBeenCalledExactlyOnceWith(workspace, id, expect.any(AbortSignal));
  expect(start).toHaveBeenCalledOnce();
});

it("recovers a move's copy receipt before the destination returns and then finishes the requested move once", async () => {
  const { client, start, get, view } = openAttempt("file", "move", "receiving", true);
  get.mockResolvedValue(copied);
  const finish = vi.mocked(api.completeWorkspaceHandoffMove);
  finish.mockResolvedValue({ id, state: "moved" });
  await advance(1);
  act(() => {
    onlineManager.setOnline(false);
    client.setQueryData(runtimeKeys.list(workspace), [{ id: destination.runtime_id, status: "offline" }]);
  });
  act(() => onlineManager.setOnline(true));
  await advance(30_000);
  expect(view.result.current.file.state).toBe("copied");
  expect(get).toHaveBeenCalledExactlyOnceWith(workspace, id, expect.any(AbortSignal));
  expect(finish).not.toHaveBeenCalled();

  act(() => client.setQueryData(runtimeKeys.list(workspace), [{ id: destination.runtime_id, status: "online" }]));
  await advance(30_000);
  expect(view.result.current.file.state).toBe("moved");
  expect(finish).toHaveBeenCalledExactlyOnceWith(workspace, id);
  expect(start).toHaveBeenCalledOnce();
});

it.each([
  { kind: "file", pause: "dialog" },
  { kind: "file", pause: "foreground" },
  { kind: "git", pause: "foreground" },
] as const)("$kind cancels an active status read when it loses $pause and checks once on return", async ({ kind, pause }) => {
  const { get, view } = openAttempt(kind);
  const previous = Promise.withResolvers<typeof receiving>();
  get.mockReturnValueOnce(previous.promise).mockResolvedValueOnce(copied);
  await advance(1);
  await advance(1500);
  expect(get).toHaveBeenCalledOnce();
  const signal = get.mock.calls[0]?.[2];
  expect(signal?.aborted).toBe(false);

  if (pause === "dialog") view.rerender({ open: false });
  else act(() => focusManager.setFocused(false));
  expect(signal?.aborted).toBe(true);
  await act(async () => previous.resolve(receiving));
  await advance(30_000);
  expect(get).toHaveBeenCalledOnce();

  if (pause === "dialog") view.rerender({ open: true });
  else act(() => focusManager.setFocused(true));
  await advance(1);
  expect(get).toHaveBeenCalledTimes(2);
  expect(view.result.current[kind].state).toBe("copied");

  view.rerender({ open: false });
  view.rerender({ open: true });
  act(() => focusManager.setFocused(false));
  act(() => focusManager.setFocused(true));
  await advance(30_000);
  expect(get).toHaveBeenCalledTimes(2);
});

it.each([
  { kind: "file", error: pending, reads: 3 },
  { kind: "file", error: denied, reads: 1 },
  { kind: "git", error: pending, reads: 3 },
  { kind: "git", error: denied, reads: 1 },
] as const)("$kind stops automatic status checks after $reads failures", async ({ kind, error, reads }) => {
  const { start, get, view } = openAttempt(kind);
  get.mockRejectedValue(error);

  await advance(1);
  for (let step = 0; step < 6; step++) await advance(5000);
  expect(view.result.current[kind].state).toBe("unknown");
  expect(get).toHaveBeenCalledTimes(reads);

  get.mockResolvedValue(copied);
  act(() => {
    if (kind === "file") view.result.current.file.checkStatus();
    else view.result.current.git.check();
  });
  await advance(1);
  expect(view.result.current[kind].state).toBe("copied");
  expect(get.mock.calls.map(([ws, key]) => [ws, key])).toEqual(Array.from({ length: reads + 1 }, () => [workspace, id]));
  expect(start).toHaveBeenCalledOnce();
});
