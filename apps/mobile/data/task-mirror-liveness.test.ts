// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { TaskMirrorLiveness, type TaskMirrorPlaybackStatus } from "./task-mirror-liveness";

afterEach(() => vi.useRealTimers());

function setup(check = vi.fn<(signal: AbortSignal) => Promise<TaskMirrorPlaybackStatus>>().mockResolvedValue("unknown")) {
  const owner = new AbortController();
  const send = vi.fn();
  const fail = vi.fn(() => owner.abort());
  const active = vi.fn(() => true);
  const viewer = new TaskMirrorLiveness({ signal: owner.signal, active, send, check, fail });
  return { owner, send, fail, active, viewer, check };
}

it("probes a quiet negotiated peer and keeps the same viewer after its matching acknowledgment", async () => {
  vi.useFakeTimers();
  const { viewer, send, check, fail } = setup();
  await vi.advanceTimersByTimeAsync(6000);
  viewer.sample(true, false);
  expect(send).not.toHaveBeenCalled();
  viewer.enable();
  await vi.advanceTimersByTimeAsync(6000);
  viewer.sample(true, false);
  expect(send).toHaveBeenCalledExactlyOnceWith("mirror:playback-probe:1");
  expect(viewer.acknowledge("mirror:playback-ack:2")).toBe(false);
  expect(viewer.acknowledge("mirror:playback-ack:1")).toBe(true);
  await vi.advanceTimersByTimeAsync(19_999);
  viewer.sample(true, false);
  expect(send).toHaveBeenCalledOnce();
  expect(check).not.toHaveBeenCalled();
  expect(fail).not.toHaveBeenCalled();
});

it.each(["unknown", "terminal", "transport_failed"] as const)("handles a quiet unanswered probe with status %s", async (state) => {
  vi.useFakeTimers();
  const check = vi.fn<(signal: AbortSignal) => Promise<TaskMirrorPlaybackStatus>>().mockResolvedValue(state);
  const { viewer, send, fail } = setup(check);
  viewer.enable();
  await vi.advanceTimersByTimeAsync(6000);
  viewer.sample(true, false);
  await vi.advanceTimersByTimeAsync(3999);
  viewer.sample(true, false);
  expect(check).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  viewer.sample(true, false);
  viewer.sample(true, false);
  await vi.advanceTimersByTimeAsync(0);
  expect(send).toHaveBeenCalledOnce();
  expect(check).toHaveBeenCalledOnce();
  expect(fail).toHaveBeenCalledExactlyOnceWith(state !== "terminal");
});

it.each(["unknown", "terminal", "transport_failed"] as const)("checks the scoped viewer after the metadata channel closes with status %s", async (state) => {
  vi.useFakeTimers();
  const check = vi.fn<(signal: AbortSignal) => Promise<TaskMirrorPlaybackStatus>>().mockResolvedValue(state);
  const { viewer, fail, active } = setup(check);
  active.mockReturnValue(false);
  viewer.metadataClosed();
  viewer.metadataClosed();
  await vi.advanceTimersByTimeAsync(0);

  expect(check).toHaveBeenCalledOnce();
  expect(fail).toHaveBeenCalledExactlyOnceWith(state !== "terminal");
});

it("upgrades an in-flight quiet probe when the metadata channel closes", async () => {
  vi.useFakeTimers();
  const response = Promise.withResolvers<TaskMirrorPlaybackStatus>();
  const check = vi.fn(() => response.promise);
  const { viewer, fail, active } = setup(check);
  viewer.enable();
  await vi.advanceTimersByTimeAsync(6000);
  viewer.sample(true, false);
  await vi.advanceTimersByTimeAsync(4000);
  viewer.sample(true, false);
  await vi.advanceTimersByTimeAsync(0);
  expect(check).toHaveBeenCalledOnce();

  active.mockReturnValue(false);
  viewer.metadataClosed();
  viewer.progress();
  response.resolve("unknown");
  await vi.advanceTimersByTimeAsync(0);
  expect(check).toHaveBeenCalledOnce();
  expect(fail).toHaveBeenCalledExactlyOnceWith(true);
});

it.each(["terminal", "unknown"] as const)("waits for an in-flight playback check after transport fails with %s status", async (status) => {
  vi.useFakeTimers();
  const response = Promise.withResolvers<TaskMirrorPlaybackStatus>();
  const { viewer, fail, check } = setup(vi.fn(() => response.promise));
  viewer.enable();
  await vi.advanceTimersByTimeAsync(6000);
  viewer.sample(true, false);
  await vi.advanceTimersByTimeAsync(4000);
  viewer.sample(true, false);
  await vi.advanceTimersByTimeAsync(0);
  expect(check).toHaveBeenCalledOnce();

  viewer.transportFailed();
  expect(fail).not.toHaveBeenCalled();
  response.resolve(status);
  await vi.advanceTimersByTimeAsync(0);
  expect(fail).toHaveBeenCalledExactlyOnceWith(status !== "terminal");
  expect(check).toHaveBeenCalledOnce();
});

it.each(["revoked", "canceled", "timed out"] as const)("handles transport failure while a closed-channel check is %s", async (result) => {
  vi.useFakeTimers();
  const response = Promise.withResolvers<TaskMirrorPlaybackStatus>();
  const check = vi.fn((_signal: AbortSignal) => response.promise);
  const { owner, viewer, fail } = setup(check);
  viewer.metadataClosed();
  await vi.advanceTimersByTimeAsync(0);
  viewer.transportFailed();
  expect(fail).not.toHaveBeenCalled();

  if (result === "revoked") response.resolve("terminal");
  if (result === "canceled") owner.abort();
  await vi.advanceTimersByTimeAsync(result === "timed out" ? 3000 : 0);
  expect(check).toHaveBeenCalledOnce();
  if (result === "canceled") expect(fail).not.toHaveBeenCalled();
  else expect(fail).toHaveBeenCalledExactlyOnceWith(result === "timed out");
});

it.each(["ack", "path recovery", "revoked", "canceled", "timeout"] as const)("settles a pending App mirror check after %s", async (outcome) => {
  vi.useFakeTimers();
  const response = Promise.withResolvers<TaskMirrorPlaybackStatus>();
  const check = vi.fn((_signal: AbortSignal) => response.promise);
  const { owner, viewer, fail } = setup(check);
  viewer.enable();
  await vi.advanceTimersByTimeAsync(6000);
  viewer.sample(true, false);
  await vi.advanceTimersByTimeAsync(4000);
  viewer.sample(true, false);
  await vi.advanceTimersByTimeAsync(0);
  expect(check).toHaveBeenCalledOnce();
  if (outcome === "ack" || outcome === "revoked") expect(viewer.acknowledge("mirror:playback-ack:1")).toBe(true);
  if (outcome === "path recovery") viewer.progress();
  if (outcome === "canceled") owner.abort();
  if (outcome === "timeout") {
    await vi.advanceTimersByTimeAsync(3000);
    expect(check.mock.calls[0]?.[0].aborted).toBe(true);
  }
  response.resolve(outcome === "revoked" ? "terminal" : "unknown");
  await vi.advanceTimersByTimeAsync(0);
  if (outcome === "revoked") expect(fail).toHaveBeenCalledExactlyOnceWith(false);
  else if (outcome === "timeout") expect(fail).toHaveBeenCalledExactlyOnceWith(true);
  else expect(fail).not.toHaveBeenCalled();
});
