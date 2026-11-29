// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { observeMirrorVideoStats } from "@multica/core/runtimes/mirror-video-stats";
import { TaskMirrorPlayback } from "./task-mirror-playback";

afterEach(() => vi.useRealTimers());

it.each([
  { scenario: "initial negotiation fails", isReconnect: false, frameAgeMs: null, mayReconnect: true },
  { scenario: "the replacement never displays a frame", isReconnect: true, frameAgeMs: null, mayReconnect: false },
  { scenario: "the replacement fails just after displaying a frame", isReconnect: true, frameAgeMs: 9_999, mayReconnect: false },
  { scenario: "another outage follows recovered playback", isReconnect: true, frameAgeMs: 10_000, mayReconnect: true },
])("decides whether to open another peer when $scenario", ({ isReconnect, frameAgeMs, mayReconnect }) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const openReplacement = vi.fn();
  const playback = new TaskMirrorPlayback({
    transportFailed: () => { if (playback.canReconnect) openReplacement(); },
    requestKeyframe: vi.fn(),
  }, isReconnect);
  if (frameAgeMs !== null) {
    expect(playback.receivedDimensions(640, 480)).toBe(true);
    vi.advanceTimersByTime(frameAgeMs);
  }

  playback.connectionChanged("failed");
  expect(openReplacement).toHaveBeenCalledTimes(mayReconnect ? 1 : 0);
});

it("keeps the startup limit until the native renderer supplies a real frame", () => {
  vi.useFakeTimers();
  const transportFailed = vi.fn();
  const playback = new TaskMirrorPlayback({ transportFailed, requestKeyframe: vi.fn() });
  playback.answerApplied();
  playback.connectionChanged("connected");
  expect(playback.receivedDimensions(0, 480)).toBe(false);
  expect(playback.receivedDimensions(NaN, 480)).toBe(false);
  expect(playback.receivedDimensions(2, 2)).toBe(false);
  expect(playback.playing).toBe(false);
  vi.advanceTimersByTime(21_999);
  expect(transportFailed).not.toHaveBeenCalled();
  playback.answerApplied();
  vi.advanceTimersByTime(1);
  expect(transportFailed).toHaveBeenCalledOnce();
  expect(playback.receivedDimensions(640, 480)).toBe(false);
});

it.each([true, false])("preserves the peer during startup recovery with a first frame=%s", (frame) => {
  vi.useFakeTimers();
  const requestKeyframe = vi.fn();
  const transportFailed = vi.fn();
  const playback = new TaskMirrorPlayback({ transportFailed, requestKeyframe });
  playback.answerApplied();
  vi.advanceTimersByTime(20_000);
  expect(requestKeyframe).toHaveBeenCalledOnce();
  playback.connectionChanged("disconnected");
  vi.advanceTimersByTime(4_000);
  expect(transportFailed).not.toHaveBeenCalled();
  playback.connectionChanged("connected");
  expect(requestKeyframe).toHaveBeenCalledTimes(2);
  vi.advanceTimersByTime(14_999);
  expect(transportFailed).not.toHaveBeenCalled();
  if (frame) expect(playback.receivedDimensions(640, 480)).toBe(true);
  vi.advanceTimersByTime(1);
  expect(transportFailed).toHaveBeenCalledTimes(frame ? 0 : 1);
  playback.close();
});

it("gives a late answer the full renderer deadline without replacing the viewer", () => {
  vi.useFakeTimers();
  const transportFailed = vi.fn();
  const playback = new TaskMirrorPlayback({ transportFailed, requestKeyframe: vi.fn() });
  vi.advanceTimersByTime(15_000);
  playback.connectionChanged("disconnected");
  vi.advanceTimersByTime(23_000);
  expect(transportFailed).not.toHaveBeenCalled();

  playback.answerApplied();
  vi.advanceTimersByTime(21_999);
  expect(transportFailed).not.toHaveBeenCalled();
  expect(playback.receivedDimensions(640, 480)).toBe(true);
  vi.advanceTimersByTime(1);
  expect(transportFailed).not.toHaveBeenCalled();
});

it("requests one startup keyframe on the same App peer before replacing it", () => {
  vi.useFakeTimers();
  const requestKeyframe = vi.fn();
  const transportFailed = vi.fn();
  const playback = new TaskMirrorPlayback({ transportFailed, requestKeyframe });
  playback.answerApplied();
  vi.advanceTimersByTime(4_999);
  expect(requestKeyframe).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(requestKeyframe).toHaveBeenCalledOnce();
  expect(playback.receivedDimensions(640, 480)).toBe(true);
  vi.advanceTimersByTime(17_000);
  expect(transportFailed).not.toHaveBeenCalled();
  expect(requestKeyframe).toHaveBeenCalledOnce();
});

it.each(["unanswered", "closed", "already displaying"] as const)("bounds negotiation when the viewer is %s", (state) => {
  vi.useFakeTimers();
  const transportFailed = vi.fn();
  const playback = new TaskMirrorPlayback({ transportFailed, requestKeyframe: vi.fn() });
  vi.advanceTimersByTime(59_999);
  expect(transportFailed).not.toHaveBeenCalled();
  if (state === "closed") playback.close();
  if (state === "already displaying") expect(playback.receivedDimensions(640, 480)).toBe(true);

  vi.advanceTimersByTime(1);
  expect(transportFailed).toHaveBeenCalledTimes(state === "unanswered" ? 1 : 0);
  playback.close();
});

it.each(["recovers", "times out", "closes"] as const)("settles a playing peer that %s after disconnecting", (mode) => {
  vi.useFakeTimers();
  const requestKeyframe = vi.fn();
  const transportFailed = vi.fn();
  const playback = new TaskMirrorPlayback({ transportFailed, requestKeyframe });
  expect(playback.receivedDimensions(640, 480)).toBe(true);
  playback.connectionChanged("disconnected");
  vi.advanceTimersByTime(9_999);
  expect(transportFailed).not.toHaveBeenCalled();

  if (mode === "recovers") playback.connectionChanged("connected");
  if (mode === "closes") playback.close();
  vi.advanceTimersByTime(20_000);
  expect(requestKeyframe).toHaveBeenCalledTimes(mode === "recovers" ? 1 : 0);
  expect(transportFailed).toHaveBeenCalledTimes(mode === "times out" ? 1 : 0);
  playback.close();
});

it("keeps the disconnected native peer until its decoder stops advancing", async () => {
  vi.useFakeTimers();
  const transportFailed = vi.fn();
  const playback = new TaskMirrorPlayback({ transportFailed, requestKeyframe: vi.fn() });
  const owner = new AbortController();
  let decoding = true;
  const now = Date.now();
  const peer = { getStats: vi.fn(async () => new Map([["video", {
    id: "video", type: "inbound-rtp", kind: "video", timestamp: Date.now(),
    framesDecoded: decoding ? Math.floor((Date.now() - now) / 1000) : 12,
  }]])) };
  playback.receivedDimensions(640, 480);
  playback.connectionChanged("disconnected");
  observeMirrorVideoStats(peer, owner.signal, { playback: {
    active: () => false,
    sourceAdvancing: () => false,
    decodedFrame: () => playback.decodedFrame(),
    requestKeyframe: vi.fn(),
    stalled: vi.fn(),
  } });
  await vi.advanceTimersByTimeAsync(12_000);
  expect(transportFailed).not.toHaveBeenCalled();
  decoding = false;
  await vi.advanceTimersByTimeAsync(2_499);
  expect(transportFailed).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(transportFailed).toHaveBeenCalledOnce();
  owner.abort();
  playback.close();
});

it.each(["quiet", "decoder stalled"] as const)("detects a %s native receiver using decoder counters", async (mode) => {
  vi.useFakeTimers();
  const requestKeyframe = vi.fn();
  const transportFailed = vi.fn();
  const playback = new TaskMirrorPlayback({ transportFailed, requestKeyframe });
  const owner = new AbortController();
  const receiving = mode === "decoder stalled";
  const peer = { getStats: vi.fn(async () => new Map([["video", {
    id: "video", type: "inbound-rtp", kind: "video", timestamp: Date.now(),
    framesReceived: receiving ? Math.floor(Date.now() / 1000) : 1, framesDecoded: 1,
  }]])) };
  expect(playback.receivedDimensions(640, 480)).toBe(true);
  observeMirrorVideoStats(peer, owner.signal, { playback: {
    active: () => playback.playing,
    sourceAdvancing: () => receiving,
    requestKeyframe,
    stalled: () => { playback.close(); transportFailed(); owner.abort(); },
  } });
  await vi.advanceTimersByTimeAsync(3000);
  expect(requestKeyframe).toHaveBeenCalledTimes(receiving ? 1 : 0);
  expect(transportFailed).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(5000);
  expect(transportFailed).toHaveBeenCalledTimes(receiving ? 1 : 0);
  owner.abort();
  playback.close();
});
