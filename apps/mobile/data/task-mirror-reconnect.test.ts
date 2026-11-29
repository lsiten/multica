// @vitest-environment node
import { onlineManager } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { scheduleTaskMirrorConnection } from "./task-mirror-reconnect";
import { TaskMirrorPlayback } from "./task-mirror-playback";

afterEach(() => { onlineManager.setOnline(true); vi.useRealTimers(); });

it("negotiates an offline open on return and starts the first-frame window after the answer", () => {
  vi.useFakeTimers();
  onlineManager.setOnline(false);
  const transportFailed = vi.fn();
  const connect = vi.fn(() => new TaskMirrorPlayback({ transportFailed, requestKeyframe: vi.fn() }));
  const stop = scheduleTaskMirrorConnection({ connectivity: onlineManager, kind: "open", connect });

  vi.advanceTimersByTime(60_000);
  expect(connect).not.toHaveBeenCalled();
  onlineManager.setOnline(true);
  expect(connect).toHaveBeenCalledOnce();
  onlineManager.setOnline(false);
  onlineManager.setOnline(true);
  vi.advanceTimersByTime(25_000);
  expect(transportFailed).not.toHaveBeenCalled();
  connect.mock.results[0]?.value.answerApplied();
  vi.advanceTimersByTime(21_999);
  expect(transportFailed).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(transportFailed).toHaveBeenCalledOnce();
  expect(connect).toHaveBeenCalledOnce();
  stop();
});

it("discards an offline open when the preview is closed before the network returns", () => {
  onlineManager.setOnline(false);
  const connect = vi.fn();
  const stop = scheduleTaskMirrorConnection({ connectivity: onlineManager, kind: "open", connect });

  stop();
  onlineManager.setOnline(true);
  expect(connect).not.toHaveBeenCalled();
});

it("reopens the preview only once and waits for connectivity through the retry delay", () => {
  vi.useFakeTimers();
  const connectivity = onlineManager;
  connectivity.setOnline(false);
  const reconnect = vi.fn();
  const stop = scheduleTaskMirrorConnection({ connectivity, kind: "reconnect", connect: reconnect });

  vi.advanceTimersByTime(5000);
  expect(reconnect).not.toHaveBeenCalled();
  connectivity.setOnline(true);
  vi.advanceTimersByTime(999);
  connectivity.setOnline(false);
  vi.advanceTimersByTime(5000);
  expect(reconnect).not.toHaveBeenCalled();

  connectivity.setOnline(true);
  vi.advanceTimersByTime(1000);
  connectivity.setOnline(false);
  connectivity.setOnline(true);
  vi.advanceTimersByTime(5000);
  expect(reconnect).toHaveBeenCalledOnce();
  stop();
});

it("discards a pending reconnect when the caller closes or revokes the attempt", () => {
  vi.useFakeTimers();
  const connectivity = onlineManager;
  connectivity.setOnline(false);
  const reconnect = vi.fn();
  const stop = scheduleTaskMirrorConnection({ connectivity, kind: "reconnect", connect: reconnect });
  connectivity.setOnline(true);
  vi.advanceTimersByTime(999);
  stop();
  connectivity.setOnline(false);
  connectivity.setOnline(true);
  vi.advanceTimersByTime(5000);
  expect(reconnect).not.toHaveBeenCalled();
});
