// @vitest-environment node
import { onlineManager } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { maintainTaskMirrorGrant } from "./task-mirror-grant";

afterEach(() => {
  onlineManager.setOnline(true);
  vi.useRealTimers();
});

const expiry = (ms: number) => new Date(Date.now() + ms).toISOString();

it("does not keep renewing when the credential caps the viewer at its original expiry", async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const fail = vi.fn();
  const expiresAt = expiry(6_000);
  const renew = vi.fn(async () => ({ expiresAt }));
  maintainTaskMirrorGrant(expiresAt, { signal: controller.signal, connectivity: onlineManager, fail, renew, classifyFailure: () => "retry" });
  await vi.advanceTimersByTimeAsync(5_999);
  expect(renew).toHaveBeenCalledOnce();
  expect(fail).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(fail).toHaveBeenCalledExactlyOnceWith(true);
  controller.abort();
});

it("renews the same live grant after connectivity returns without offline requests", async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const fail = vi.fn();
  const renew = vi.fn(async () => ({ expiresAt: expiry(30_000) }));
  onlineManager.setOnline(false);
  maintainTaskMirrorGrant(expiry(12_000), { signal: controller.signal, connectivity: onlineManager, fail, renew, classifyFailure: () => "retry" });
  await vi.advanceTimersByTimeAsync(8_000);
  expect(renew).not.toHaveBeenCalled();
  expect(fail).not.toHaveBeenCalled();
  onlineManager.setOnline(true);
  await vi.advanceTimersByTimeAsync(4_000);
  expect(renew).toHaveBeenCalledExactlyOnceWith(controller.signal);
  expect(fail).not.toHaveBeenCalled();
  controller.abort();
});

it("expires an offline grant and stops scheduling renewals on that viewer", async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const fail = vi.fn();
  const renew = vi.fn();
  onlineManager.setOnline(false);
  maintainTaskMirrorGrant(expiry(10_000), { signal: controller.signal, connectivity: onlineManager, fail, renew, classifyFailure: () => "retry" });
  await vi.advanceTimersByTimeAsync(10_000);
  expect(fail).toHaveBeenCalledExactlyOnceWith(true);
  onlineManager.setOnline(true);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(renew).not.toHaveBeenCalled();
  controller.abort();
});

it("retries a transient failure before expiry and treats a denied grant as terminal", async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const fail = vi.fn();
  const renew = vi.fn().mockRejectedValueOnce(new TypeError("network unavailable")).mockResolvedValueOnce(null);
  maintainTaskMirrorGrant(expiry(12_000), {
    signal: controller.signal, connectivity: onlineManager, fail, renew, classifyFailure: (error) => error instanceof TypeError ? "retry" : "terminal",
  });
  await vi.advanceTimersByTimeAsync(6_999);
  expect(renew).toHaveBeenCalledOnce();
  expect(fail).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(fail).toHaveBeenCalledExactlyOnceWith(false);
  await vi.advanceTimersByTimeAsync(6000);
  expect(renew).toHaveBeenCalledTimes(2);
  controller.abort();
});

it.each([4_000, 7_000])("honors a %d ms renewal wait for a playing viewer even when connectivity bounces", async (retryAfterMs) => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const fail = vi.fn();
  const limited = Object.assign(new Error("Grant renewal throttled"), { retryAfterMs });
  const renew = vi.fn().mockRejectedValueOnce(limited).mockImplementation(async () => ({ expiresAt: expiry(30_000) }));
  maintainTaskMirrorGrant(expiry(12_000), {
    signal: controller.signal, connectivity: onlineManager, fail, renew,
    classifyFailure: () => "retry",
    retryAfterMs: (error) => error === limited ? limited.retryAfterMs : undefined,
  });
  await vi.advanceTimersByTimeAsync(6_000);
  onlineManager.setOnline(false);
  await vi.advanceTimersByTimeAsync(2_000);
  onlineManager.setOnline(true);
  const delayFits = retryAfterMs === 4_000;
  await vi.advanceTimersByTimeAsync(delayFits ? 1_999 : 3_999);
  expect(renew).toHaveBeenCalledExactlyOnceWith(controller.signal);
  expect(fail).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  if (delayFits) {
    expect(renew.mock.calls).toEqual([[controller.signal], [controller.signal]]);
    expect(fail).not.toHaveBeenCalled();
  } else {
    expect(renew).toHaveBeenCalledOnce();
    expect(fail).toHaveBeenCalledExactlyOnceWith(true);
  }
  controller.abort();
});

it("requests a reconnect once when renewal reports that the control connection was replaced", async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const fail = vi.fn();
  const renew = vi.fn().mockRejectedValue(new Error("retired connection"));
  maintainTaskMirrorGrant(expiry(12_000), {
    signal: controller.signal, connectivity: onlineManager, fail, renew,
    classifyFailure: () => "reconnect",
  });
  await vi.advanceTimersByTimeAsync(6_000);
  expect(fail).toHaveBeenCalledExactlyOnceWith(true);
  await vi.advanceTimersByTimeAsync(12_000);
  expect(renew).toHaveBeenCalledOnce();
  controller.abort();
});

it("ignores renewal completion after cancellation", async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const fail = vi.fn();
  const delayed = Promise.withResolvers<{ readonly expiresAt: string }>();
  const renew = vi.fn(() => delayed.promise);
  maintainTaskMirrorGrant(expiry(12_000), { signal: controller.signal, connectivity: onlineManager, fail, renew, classifyFailure: () => "retry" });
  await vi.advanceTimersByTimeAsync(6000);
  controller.abort();
  delayed.resolve({ expiresAt: expiry(12_000) });
  await vi.advanceTimersByTimeAsync(12_000);
  expect(renew).toHaveBeenCalledOnce();
  expect(fail).not.toHaveBeenCalled();
});
