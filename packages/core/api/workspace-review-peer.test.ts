// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { onlineManager } from "@tanstack/react-query";
import { noopLogger } from "../logger";
import { setCurrentWorkspace } from "../platform/workspace-storage";
import { ApiClient, ApiError } from "./client";
import { setApiRequestObserver } from "./request-observer";
import { setSchemaLogger } from "./schema";
import { isWorkspaceReviewPeerAtCapacity, renewWorkspaceReviewPeerLease, workspaceReviewPeerAdmissionBackoff, WorkspaceReviewPeerContractError,
  WorkspaceReviewPeerReads, type WorkspaceReviewPeerLease } from "./workspace-review-peer";

const workspace = "d659c2df-5518-4164-b32d-3ea24ec5fd8f";
const target = { runtime_id: "6b7567ed-ddb9-4fd9-a726-730ace275bd3", task_id: "eb4fd229-98b7-4164-8c37-a2516a5f677e", path: "/project/checkout", scope: "checkout" } as const;
const offer = { ...target, action: "offer", sdp: { type: "offer", sdp: "private-offer" } } as const;
const lease = { session_id: "fd125285-978f-4fc0-90ef-428e484f9fd5", expires_at: "2999-01-01T00:00:00Z" };
const answer = {
  ...lease, sdp: { type: "answer", sdp: "private-answer" },
  cancel_reads: true, parallel_reads: true, directory_positions: true, history_positions: true,
};
const refresh = { ...target, action: "refresh", session_id: lease.session_id } as const;
const close = { ...target, action: "close", session_id: lease.session_id } as const;

afterEach(() => {
  onlineManager.setOnline(true);
  vi.unstubAllGlobals();
  vi.useRealTimers();
  setCurrentWorkspace(null, null);
  setApiRequestObserver(null);
  setSchemaLogger(noopLogger);
});

it.each([
  { status: 429, body: { code: "workspace_review_peer_capacity_reached" }, expected: true },
  { status: 429, body: { code: "rate_limited" }, expected: false },
  { status: 429, body: { code: true }, expected: false },
  { status: 429, body: null, expected: false },
  { status: 403, body: { code: "workspace_review_peer_capacity_reached" }, expected: false },
])("recognizes only a valid runtime capacity response (status $status, code $body.code)", ({ status, body, expected }) => {
  expect(isWorkspaceReviewPeerAtCapacity(status, body)).toBe(expected);
});

it.each([
  { status: 429, code: "workspace_review_peer_capacity_reached", delay: 1_000, expected: 2_000 },
  { status: 429, code: "workspace_review_peer_capacity_reached", delay: 7_000, expected: 7_000 },
  { status: 503, code: "unavailable", delay: 7_000, expected: 7_000 },
  { status: 429, code: "rate_limited", delay: undefined, expected: 0 },
  { status: 403, code: "forbidden", delay: 7_000, expected: 0 },
])("scopes a runtime admission delay for $status $code with Retry-After $delay", ({ status, code, delay, expected }) => {
  expect(workspaceReviewPeerAdmissionBackoff(status, { code }, delay)).toBe(expected);
});

it.each(["lease expires before retry", "session ends during retry delay"] as const)("never retries a transient renewal when the %s", async (reason) => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const failure = new TypeError("network unavailable");
  const renew = vi.fn<() => Promise<WorkspaceReviewPeerLease>>().mockRejectedValue(failure);
  const pending = renewWorkspaceReviewPeerLease({
    connectivity: onlineManager,
    deadline: Date.now() + (reason === "lease expires before retry" ? 1_000 : 15_000),
    signal: controller.signal,
    isCurrent: () => true,
    renew,
    httpStatus: () => undefined,
  });
  const rejected = expect(pending).rejects.toBe(failure);
  await vi.advanceTimersByTimeAsync(0);
  if (reason === "session ends during retry delay") controller.abort();
  await vi.advanceTimersByTimeAsync(1_000);
  await rejected;
  expect(renew).toHaveBeenCalledOnce();
});

it("discards a successful renewal that arrives after the original lease expires", async () => {
  vi.useFakeTimers();
  const response = Promise.withResolvers<WorkspaceReviewPeerLease>();
  const pending = renewWorkspaceReviewPeerLease({
    connectivity: onlineManager,
    deadline: Date.now() + 1_000,
    signal: new AbortController().signal,
    isCurrent: () => true,
    renew: () => response.promise,
    httpStatus: () => undefined,
  });
  await vi.advanceTimersByTimeAsync(1_000);
  response.resolve(lease);
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
});

it("retains the original lease through repeated transient errors without a third renewal request", async () => {
  vi.useFakeTimers();
  const first = new ApiError("Unavailable", 503, "", undefined, 5_000);
  const second = new ApiError("Throttled", 429, "", undefined, 1_000);
  const renew = vi.fn<() => Promise<WorkspaceReviewPeerLease>>().mockRejectedValueOnce(first).mockRejectedValueOnce(second);
  const settled = vi.fn();
  const pending = renewWorkspaceReviewPeerLease({
    connectivity: onlineManager,
    deadline: Date.now() + 15_000,
    signal: new AbortController().signal,
    isCurrent: () => true,
    renew,
    httpStatus: (error) => error instanceof ApiError ? error.status : undefined,
    retryAfterMs: (error) => error instanceof ApiError ? error.retryAfterMs : undefined,
  }).catch(settled);
  await vi.advanceTimersByTimeAsync(4_999);
  expect(renew).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  expect(renew).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(9_999);
  expect(settled).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await pending;
  expect(settled).toHaveBeenCalledExactlyOnceWith(second);
  expect(renew).toHaveBeenCalledTimes(2);
});

it("scopes signaling and mirror ICE to the requested workspace and keeps SDP out of request telemetry", async () => {
  setCurrentWorkspace("ambient-workspace", "ambient-id");
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(Response.json({ ice_servers: [], ice_transport_policy: "relay" }))
    .mockResolvedValueOnce(Response.json(answer))
    .mockResolvedValueOnce(Response.json(lease))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", fetchMock);
  const onStart = vi.fn();
  setApiRequestObserver({ onStart, onEnd: vi.fn() });
  const api = new ApiClient("https://api.test", { getToken: () => "test-token" });

  expect(await api.getMirrorICEConfig(target.runtime_id, { workspaceId: workspace, signal: new AbortController().signal })).toMatchObject({ ice_transport_policy: "relay" });
  await expect(api.signalWorkspaceReviewPeer(workspace, offer)).resolves.toEqual(answer);
  await expect(api.signalWorkspaceReviewPeer(workspace, refresh)).resolves.toEqual(lease);
  await expect(api.signalWorkspaceReviewPeer(workspace, close)).resolves.toBeUndefined();

  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
    `https://api.test/api/runtimes/${target.runtime_id}/mirror/config`,
    "https://api.test/api/local-reviews/workspace-peer?cancel_reads=1&parallel_reads=1&directory_positions=1&history_positions=1&directory_authority=1&claim_affinity=1",
    ...Array(2).fill("https://api.test/api/local-reviews/workspace-peer"),
  ]);
  expect(fetchMock.mock.calls.slice(1).map(([, init]) => JSON.parse(init.body))).toEqual([offer, refresh, close]);
  for (const [, init] of fetchMock.mock.calls) {
    expect(init.headers).toMatchObject({ "X-Workspace-ID": workspace, "X-Workspace-Slug": "", Authorization: "Bearer test-token" });
  }
  expect(onStart.mock.calls.map(([request]) => request.body)).toEqual([null, null, null, null]);
});

it("retains valid directory authority and ignores malformed authority while keeping signaling usable", async () => {
  const authority = { directory_id: "a".repeat(64), file_operations_supported: true };
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce(Response.json({ ...answer, directory_authority: authority }))
    .mockResolvedValueOnce(Response.json({ ...answer, directory_authority: { ...authority, directory_id: "forged" } })));
  const api = new ApiClient("https://api.test", { getToken: () => "test-token" });
  await expect(api.signalWorkspaceReviewPeer(workspace, offer)).resolves.toEqual({ ...answer, directory_authority: authority });
  await expect(api.signalWorkspaceReviewPeer(workspace, offer)).resolves.toEqual(answer);
});

it("routes lease controls to the answering process and verifies the renewal claimant", async () => {
  const instance = "b".repeat(32);
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(Response.json({ ...answer, relay_instance: instance }))
    .mockResolvedValueOnce(Response.json({ ...lease, relay_instance: instance }))
    .mockResolvedValueOnce(Response.json({ ...lease, relay_instance: "c".repeat(32) }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", fetchMock);
  const api = new ApiClient("https://api.test");
  await expect(api.signalWorkspaceReviewPeer(workspace, offer)).resolves.toMatchObject({ relay_instance: instance });
  await expect(api.signalWorkspaceReviewPeer(workspace, { ...refresh, relay_instance: instance })).resolves.toMatchObject({ relay_instance: instance });
  await expect(api.signalWorkspaceReviewPeer(workspace, { ...refresh, relay_instance: instance })).rejects.toBeInstanceOf(WorkspaceReviewPeerContractError);
  await expect(api.signalWorkspaceReviewPeer(workspace, { ...close, relay_instance: instance })).resolves.toBeUndefined();
  expect(fetchMock.mock.calls.slice(1).map(([url, init]) => [new URL(url).search, JSON.parse(init.body)])).toEqual([
    [`?relay_instance=${instance}`, refresh], [`?relay_instance=${instance}`, refresh], [`?relay_instance=${instance}`, close],
  ]);
});

it("cancels a negotiated read only after the last subscriber leaves and drains its acknowledgment", async () => {
  const send = vi.fn();
  const close = vi.fn();
  const reader = new WorkspaceReviewPeerReads(send, close, close);
  reader.enableReadCancellation();
  const request = { op: "directories.list", path: "src" };
  const a = new AbortController();
  const b = new AbortController();
  const first = reader.read(request, a.signal);
  const second = reader.read(request, b.signal);
  a.abort();
  await expect(first).rejects.toMatchObject({ name: "AbortError" });
  expect(send).toHaveBeenCalledOnce();
  b.abort();
  await expect(second).rejects.toMatchObject({ name: "AbortError" });
  expect(send).toHaveBeenLastCalledWith(JSON.stringify({ id: 1, op: "cancel" }));

  const resumed = reader.read(request);
  reader.receive(JSON.stringify({ id: 1, error: "failed" }));
  await vi.waitFor(() => expect(send).toHaveBeenLastCalledWith(JSON.stringify({ ...request, id: 2 })));
  reader.receive(JSON.stringify({ id: 2, result: { path: "src" } }));
  await expect(resumed).resolves.toEqual({ path: "src" });
  expect(close).not.toHaveBeenCalled();
});

it("drains a canceled read without sending an unsupported command to an older peer", async () => {
  const send = vi.fn();
  const reader = new WorkspaceReviewPeerReads(send, vi.fn(), vi.fn());
  const abort = new AbortController();
  const request = { op: "directories.list", path: "src" };
  const abandoned = reader.read(request, abort.signal);
  abort.abort();
  await expect(abandoned).rejects.toMatchObject({ name: "AbortError" });
  expect(send).toHaveBeenCalledOnce();
  const joined = reader.read(request);
  reader.receive(JSON.stringify({ id: 1, result: { path: "src" } }));
  await expect(joined).resolves.toEqual({ path: "src" });
});

it.each(["git.history", "directories.list"])("retires a parallel peer when a timed-out %s cancellation does not drain", async (op) => {
  vi.useFakeTimers();
  const send = vi.fn();
  const transportFailed = vi.fn(() => reader.dispose());
  const reader = new WorkspaceReviewPeerReads(send, vi.fn(), transportFailed);
  reader.enableReadCancellation();
  reader.enableParallelReads();

  const read = reader.read({ op });
  await vi.advanceTimersByTimeAsync(2_500);
  await expect(read).resolves.toBeUndefined();
  expect(send).toHaveBeenLastCalledWith(JSON.stringify({ id: 1, op: "cancel" }));
  expect(transportFailed).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(2_500);
  expect(transportFailed).toHaveBeenCalledOnce();
  await expect(reader.read({ op: "directories.list" })).resolves.toBeUndefined();
  expect(send).toHaveBeenCalledTimes(2);
});

it.each(["cancellation", "parallel reads"])("retires the timed-out connection when the runtime only offers %s", async (feature) => {
  vi.useFakeTimers();
  const send = vi.fn();
  const transportFailed = vi.fn(() => reader.dispose());
  const reader = new WorkspaceReviewPeerReads(send, vi.fn(), transportFailed);
  if (feature === "cancellation") reader.enableReadCancellation();
  else reader.enableParallelReads();

  const read = reader.read({ op: "git.history" });
  await vi.advanceTimersByTimeAsync(2_500);
  await expect(read).resolves.toBeUndefined();
  expect(transportFailed).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledOnce();
});

it("rejects invalid answer fields, a different refresh session, and close responses with a body", async () => {
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce(Response.json({ ...answer, sdp: { type: "offer", sdp: "private-answer" } }))
    .mockResolvedValueOnce(Response.json({ ...answer, directory_positions: "true" }))
    .mockResolvedValueOnce(Response.json({ ...answer, history_positions: "true" }))
    .mockResolvedValueOnce(Response.json({ ...lease, session_id: target.runtime_id }))
    .mockResolvedValueOnce(Response.json(lease)));
  const warn = vi.fn();
  setSchemaLogger({ ...noopLogger, warn });
  const api = new ApiClient("https://api.test");

  await expect(api.signalWorkspaceReviewPeer(workspace, offer)).rejects.toBeInstanceOf(WorkspaceReviewPeerContractError);
  await expect(api.signalWorkspaceReviewPeer(workspace, offer)).rejects.toBeInstanceOf(WorkspaceReviewPeerContractError);
  await expect(api.signalWorkspaceReviewPeer(workspace, offer)).rejects.toBeInstanceOf(WorkspaceReviewPeerContractError);
  await expect(api.signalWorkspaceReviewPeer(workspace, refresh)).rejects.toBeInstanceOf(WorkspaceReviewPeerContractError);
  await expect(api.signalWorkspaceReviewPeer(workspace, close)).rejects.toBeInstanceOf(WorkspaceReviewPeerContractError);
  expect(warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ received: "[redacted]" }));
  expect(JSON.stringify(warn.mock.calls)).not.toContain("private-answer");
});

it("rejects invalid selectors and auth expiry in background signaling does not log out the application", async () => {
  const fetchMock = vi.fn().mockResolvedValueOnce(Response.json({ error: "expired" }, { status: 401 }));
  vi.stubGlobal("fetch", fetchMock);
  const onUnauthorized = vi.fn();
  const api = new ApiClient("https://api.test", { onUnauthorized });
  api.setToken("existing-token");
  await expect(api.signalWorkspaceReviewPeer(workspace, { ...offer, project_resource_id: target.task_id })).rejects.toBeInstanceOf(WorkspaceReviewPeerContractError);
  expect(fetchMock).not.toHaveBeenCalled();
  await expect(api.signalWorkspaceReviewPeer(workspace, offer)).rejects.toMatchObject({ status: 401 });
  expect(onUnauthorized).not.toHaveBeenCalled();
  expect(api.getToken()).toBe("existing-token");
});
