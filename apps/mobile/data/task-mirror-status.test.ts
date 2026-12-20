// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { onlineManager } from "@tanstack/react-query";
import { readMirrorIceConfig, sendMirrorOfferWhenOnline } from "@multica/core/runtimes/mirror-signaling";
import type { VscreenScope, VscreenViewerSession } from "@multica/core/types/vscreen";
import { api } from "./api";

vi.hoisted(() => { process.env.EXPO_PUBLIC_API_URL = "https://api.example.test"; });
vi.mock("@/data/workspace-store", () => ({ getCurrentSlug: () => "fixture" }));

const scope = { backendIdentity: "https://api.example.test", workspaceId: "workspace", runtimeId: "runtime", accountId: "account" } satisfies VscreenScope;
const viewer = {
  sessionId: "session", viewerId: "viewer",
  binding: {
    resource: { ...scope, uid: 501 },
    source: { kind: "physical", sourceId: "display:1" },
    nativeEpoch: "epoch", generation: "capture", primary: true,
  },
} satisfies VscreenViewerSession;
const status = { id: viewer.sessionId, viewer_id: viewer.viewerId, workspace_id: scope.workspaceId, runtime_id: scope.runtimeId, user_id: scope.accountId };

afterEach(() => {
  onlineManager.setOnline(true);
  vi.useRealTimers();
  api.setToken(null);
  vi.unstubAllGlobals();
});

it("binds ordered wheel updates to the approved viewer and leaves ordinary clicks unsequenced", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ state: "controlling", control_id: "lease", ordered_moves: true, ordered_scroll: true }))
    .mockResolvedValueOnce(Response.json({ clipboard: null }))
    .mockResolvedValueOnce(Response.json({ clipboard: null }));
  vi.stubGlobal("fetch", fetch);
  const transport = api.taskDesktopControl(scope, viewer.sessionId);
  const stream = transport.newStream();
  const signal = new AbortController().signal;
  expect(await transport.request()).toMatchObject({ controlId: "lease", orderedMoves: true, orderedScroll: true });
  const pointer = { source: viewer.binding.source, x: 0.5, y: 0.25 };
  await transport.send("lease", { ...pointer, action: "scroll", dy: -4 }, signal, { stream, sequence: 6, scrollBatch: 4 });
  await transport.send("lease", { ...pointer, action: "click" }, signal);
  const [url, init] = fetch.mock.calls[1]!;
  expect(url).toBe("https://api.example.test/api/runtimes/runtime/mirror/sessions/session/control/input");
  expect(new Headers(init?.headers).get("X-Mirror-Control-ID")).toBe("lease");
  expect(JSON.parse(String(init?.body))).toMatchObject({
    source: { kind: "physical", source_id: "display:1" }, action: "scroll", dy: -4,
    move_order: { control_id: "lease", stream, sequence: 6, scroll_batch: 4 },
  });
  expect(JSON.parse(String(fetch.mock.calls[2]?.[1]?.body))).not.toHaveProperty("move_order");
});

it.each(["recovers", "expires"] as const)("keeps the ICE retry on the original runtime when App connectivity %s", async (mode) => {
  vi.useFakeTimers();
  api.setToken("fixture-token");
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(new Response("{}", { status: 503, headers: { "Retry-After": "3" } }))
    .mockResolvedValueOnce(Response.json({ ice_servers: [], turn_configured: false }));
  vi.stubGlobal("fetch", fetch);
  const config = readMirrorIceConfig({
    signal: new AbortController().signal,
    connectivity: onlineManager,
    read: (signal) => api.getWorkspacePeerICE(scope, signal),
  });
  const outcome = mode === "expires"
    ? expect(config).rejects.toMatchObject({ name: "MirrorIceConfigUnavailable" })
    : expect(config).resolves.toMatchObject({ ice_servers: [] });
  await vi.advanceTimersByTimeAsync(0);
  onlineManager.setOnline(false);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(fetch).toHaveBeenCalledOnce();
  if (mode === "expires") await vi.advanceTimersByTimeAsync(15_000);
  onlineManager.setOnline(true);
  await outcome;
  expect(fetch.mock.calls.map(([url, init]) => [url, new Headers(init?.headers).get("X-Workspace-ID")])).toEqual(
    Array.from({ length: mode === "expires" ? 1 : 2 }, () => [
      "https://api.example.test/api/runtimes/runtime/mirror/config", scope.workspaceId,
    ]),
  );
});

it.each(["recovers", "canceled", "expires"] as const)("only sends the App mirror offer when the same attempt %s online", async (mode) => {
  vi.useFakeTimers();
  onlineManager.setOnline(false);
  api.setToken("fixture-token");
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({}));
  vi.stubGlobal("fetch", fetch);
  const controller = new AbortController();
  let sdp = "first-offer";
  const pending = sendMirrorOfferWhenOnline({
    signal: controller.signal,
    connectivity: onlineManager,
    send: () => api.taskPreviewMirror(scope).open({
      taskId: "task", viewerId: viewer.viewerId, binding: viewer.binding, offer: { type: "offer", sdp },
    }, controller.signal),
  });
  const outcome = mode === "recovers"
    ? expect(pending).resolves.toBeNull()
    : expect(pending).rejects.toMatchObject({ name: mode === "canceled" ? "AbortError" : "TimeoutError" });
  await vi.advanceTimersByTimeAsync(mode === "expires" ? 10_000 : 9_999);
  expect(fetch).not.toHaveBeenCalled();
  if (mode === "canceled") controller.abort();
  sdp = "latest-offer";
  onlineManager.setOnline(true);
  await outcome;
  if (mode === "recovers") {
    expect(fetch).toHaveBeenCalledExactlyOnceWith("https://api.example.test/api/runtimes/runtime/mirror/sessions",
      expect.objectContaining({ method: "POST", headers: expect.objectContaining({ "X-Workspace-ID": scope.workspaceId }) }));
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toMatchObject({
      task_id: "task", viewer_id: viewer.viewerId, offer: { type: "offer", sdp: "latest-offer" },
    });
  } else expect(fetch).not.toHaveBeenCalled();
});

it.each([
  { payload: { ...status, state: "closed" }, result: "terminal" },
  { payload: { ...status, state: "failed", failure_reason: "transport" }, result: "transport_failed" },
  { payload: { ...status, viewer_id: "other-viewer", state: "closed" }, result: "unknown" },
])("checks only the bound App playback status and treats the response as $result", async ({ payload, result }) => {
  api.setToken("fixture-token");
  const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () => Response.json(payload));
  vi.stubGlobal("fetch", fetch);
  await expect(api.taskPreviewMirror(scope).playbackStatus(viewer, new AbortController().signal)).resolves.toBe(result);
  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    "https://api.example.test/api/runtimes/runtime/mirror/sessions/session?wait_for_answer=1&status_only=1",
    expect.objectContaining({ method: "GET", headers: expect.objectContaining({ "X-Workspace-ID": scope.workspaceId }) }),
  );
});
