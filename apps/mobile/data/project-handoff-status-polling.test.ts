// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { createProjectHandoffStatusPolling } from "./project-handoff-status-polling";

afterEach(() => vi.useRealTimers());

it("checks a stored move receipt once on client reconnect while the destination stays offline", async () => {
  vi.useFakeTimers();
  const read = vi.fn(async () => {});
  const polling = createProjectHandoffStatusPolling(read);
  polling.setForeground(true);
  polling.setAvailability({ online: false, destination: "offline", mode: "move-receipt" }, true);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(read).not.toHaveBeenCalled();

  polling.setAvailability({ online: true, destination: "offline", mode: "move-receipt" }, true);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(read).toHaveBeenCalledOnce();
  polling.setAvailability({ online: true, destination: "online", mode: "move-receipt" }, true);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(read).toHaveBeenCalledOnce();
});

it("holds a reconnect observed during Finish Move until its response is lost", async () => {
  vi.useFakeTimers();
  const read = vi.fn(async () => {});
  const polling = createProjectHandoffStatusPolling(read);
  polling.setForeground(true);
  polling.setAvailability({ online: false, destination: "offline", mode: "finishing-move" }, true);
  polling.setAvailability({ online: true, destination: "offline", mode: "finishing-move" }, true);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(read).not.toHaveBeenCalled();

  polling.setAvailability({ online: true, destination: "offline", mode: "move-receipt" }, true);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(read).toHaveBeenCalledOnce();
});

it("pauses while offline and checks once on foreground recovery after idle polling stops", async () => {
  vi.useFakeTimers();
  const read = vi.fn(async () => {});
  const polling = createProjectHandoffStatusPolling(read);
  polling.setForeground(true);
  polling.setEnabled(true);
  polling.setAvailability({ online: true, destination: "offline" }, true);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(read).not.toHaveBeenCalled();

  polling.setEnabled(false);
  polling.setForeground(false);
  polling.setAvailability({ online: true, destination: "online" }, true);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(read).not.toHaveBeenCalled();
  polling.setForeground(true);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(read).toHaveBeenCalledOnce();
  polling.setAvailability({ online: true, destination: "offline" }, false);
  polling.setAvailability({ online: true, destination: "online" }, false);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(read).toHaveBeenCalledOnce();
  polling.setForeground(false);
});

it("cancels a local offline read and checks once on client reconnect while the destination stays offline", async () => {
  vi.useFakeTimers();
  const first = Promise.withResolvers<void>();
  const read = vi.fn(async (_signal: AbortSignal) => {}).mockReturnValueOnce(first.promise);
  const polling = createProjectHandoffStatusPolling(read);
  polling.setEnabled(true);
  polling.setForeground(true);
  await vi.advanceTimersByTimeAsync(2_500);
  expect(read).toHaveBeenCalledOnce();

  polling.setAvailability({ online: false, destination: "offline" }, true);
  expect(read.mock.calls[0]?.[0].aborted).toBe(true);
  first.resolve();
  polling.setAvailability({ online: true, destination: "offline" }, true);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(read).toHaveBeenCalledTimes(2);
  expect(read.mock.calls[1]?.[0].aborted).toBe(false);
  polling.setForeground(false);
});

it("aborts a status read when the destination drops and reconciles after a rapid reconnect", async () => {
  vi.useFakeTimers();
  const first = Promise.withResolvers<void>();
  const read = vi.fn(async (_signal: AbortSignal) => {}).mockReturnValueOnce(first.promise);
  const polling = createProjectHandoffStatusPolling(read);
  polling.setForeground(true);
  polling.setEnabled(true);
  await vi.advanceTimersByTimeAsync(2_500);
  polling.setEnabled(false);
  expect(read).toHaveBeenCalledOnce();

  polling.setAvailability({ online: true, destination: "offline" }, true);
  expect(read.mock.calls[0]?.[0].aborted).toBe(true);
  polling.setAvailability({ online: true, destination: "online" }, true);
  expect(read).toHaveBeenCalledOnce();
  first.resolve();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(read).toHaveBeenCalledTimes(2);
  expect(read.mock.calls[1]?.[0].aborted).toBe(false);
});

it("does not issue status reads in the background and resumes with the same reader", async () => {
  vi.useFakeTimers();
  const id = "original-handoff";
  const fetchStatus = vi.fn(async (_id: string, _signal: AbortSignal) => {});
  const polling = createProjectHandoffStatusPolling((signal) => fetchStatus(id, signal));
  polling.setEnabled(true);
  polling.setForeground(true);
  await vi.advanceTimersByTimeAsync(1_000);
  polling.setForeground(false);
  polling.check();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(fetchStatus).not.toHaveBeenCalled();

  polling.setForeground(true);
  await vi.advanceTimersByTimeAsync(2_500);
  expect(fetchStatus).toHaveBeenCalledOnce();
  expect(fetchStatus).toHaveBeenCalledWith(id, expect.any(AbortSignal));
  polling.setForeground(false);
});

it.each(["online", "offline"] as const)("checks an unresolved receipt once on foreground return with an %s destination", async (destination) => {
  vi.useFakeTimers();
  let retryAt: number | undefined;
  const read = vi.fn(async (_signal: AbortSignal) => {});
  const polling = createProjectHandoffStatusPolling(read, () => retryAt);
  polling.setForeground(true);
  polling.setAvailability({ online: true, destination }, true);
  expect(read).not.toHaveBeenCalled();

  polling.setForeground(false);
  retryAt = Date.now() + 9_000;
  await vi.advanceTimersByTimeAsync(4_000);
  polling.setForeground(true);
  await vi.advanceTimersByTimeAsync(4_999);
  expect(read).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(read).toHaveBeenCalledOnce();
  expect(read.mock.calls[0]?.[0].aborted).toBe(false);

  await vi.advanceTimersByTimeAsync(30_000);
  expect(read).toHaveBeenCalledOnce();
  polling.setAvailability({ online: true, destination }, false);
  polling.setForeground(false);
  polling.setForeground(true);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(read).toHaveBeenCalledOnce();
});

it("aborts an in-flight read on backgrounding and waits for it to settle before resuming", async () => {
  vi.useFakeTimers();
  const first = Promise.withResolvers<void>();
  const fetchStatus = vi.fn(async (_signal: AbortSignal) => {}).mockReturnValueOnce(first.promise);
  const polling = createProjectHandoffStatusPolling(fetchStatus);
  polling.setEnabled(true);
  polling.setForeground(true);
  await vi.advanceTimersByTimeAsync(2_500);
  const original = fetchStatus.mock.calls[0]?.[0];
  expect(original?.aborted).toBe(false);
  polling.setForeground(false);
  expect(original?.aborted).toBe(true);
  polling.setForeground(true);
  polling.check();
  await vi.advanceTimersByTimeAsync(2_500);
  expect(fetchStatus).toHaveBeenCalledOnce();
  first.resolve();
  await vi.advanceTimersByTimeAsync(2_500);
  expect(fetchStatus).toHaveBeenCalledTimes(2);
  expect(fetchStatus.mock.calls[1]?.[0]).not.toBe(original);
  polling.setForeground(false);
});

it("keeps manual status checking available after automatic polling stops", async () => {
  vi.useFakeTimers();
  const fetchStatus = vi.fn(async (_signal: AbortSignal) => {});
  const polling = createProjectHandoffStatusPolling(fetchStatus);
  polling.setForeground(true);
  polling.setEnabled(true);
  polling.setEnabled(false);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(fetchStatus).not.toHaveBeenCalled();
  polling.check();
  polling.check();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(fetchStatus).toHaveBeenCalledOnce();
  polling.setForeground(false);
});
