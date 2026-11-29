// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { waitForTaskMirrorAnswer } from "./task-mirror-answer";
import { ApiError } from "./api";

vi.hoisted(() => { process.env.EXPO_PUBLIC_API_URL = "https://api.example.test"; });
vi.mock("@/data/workspace-store", () => ({ getCurrentSlug: () => "fixture" }));

afterEach(() => vi.useRealTimers());

const offered = { state: "offered" } as const;
const answer = { type: "answer", sdp: "runtime-answer" } as const;
const answered = { state: "answered", answer } as const;

it("applies an inline mirror answer without another status request", async () => {
  const read = vi.fn();
  await expect(waitForTaskMirrorAnswer({ initial: answered, read, signal: new AbortController().signal })).resolves.toEqual(answer);
  expect(read).not.toHaveBeenCalled();
});

it("backs off an old server's pending answer without opening another viewer", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const read = vi.fn().mockResolvedValueOnce(offered).mockResolvedValueOnce(answered);
  const pending = waitForTaskMirrorAnswer({ initial: offered, read, signal: new AbortController().signal });
  await vi.advanceTimersByTimeAsync(299);
  expect(read).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  await expect(pending).resolves.toEqual(answer);
  expect(read).toHaveBeenCalledTimes(2);
});

it.each(["answered", "revoked", "canceled"] as const)("keeps the original answer wait through a temporary failure until it is %s", async (outcome) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const unavailable = new ApiError("Temporarily unavailable", 503);
  const revoked = new ApiError("Viewer revoked", 403);
  const read = vi.fn<(signal: AbortSignal) => Promise<typeof answered>>().mockRejectedValueOnce(unavailable)
    .mockResolvedValue(answered);
  if (outcome === "revoked") read.mockRejectedValueOnce(revoked);
  const controller = new AbortController();
  const pending = waitForTaskMirrorAnswer({ initial: offered, read, signal: controller.signal });
  const observed = pending.then((result) => result, (error: unknown) => error);
  await vi.advanceTimersByTimeAsync(299);
  expect(read).toHaveBeenCalledOnce();
  if (outcome === "canceled") controller.abort();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(read).toHaveBeenCalledTimes(outcome === "canceled" ? 1 : 2);
  if (outcome === "answered") expect(await observed).toEqual(answer);
  else if (outcome === "revoked") expect(await observed).toBe(revoked);
  else expect(await observed).toMatchObject({ name: "AbortError" });
});

it.each(["canceled", "revoked"] as const)("ends the status wait when the viewing attempt is %s", async (mode) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const controller = new AbortController();
  const read = vi.fn().mockResolvedValueOnce(mode === "canceled" ? offered : { state: "closed" });
  const pending = waitForTaskMirrorAnswer({ initial: offered, read, signal: controller.signal });
  const rejected = expect(pending).rejects.toMatchObject({ name: mode === "canceled" ? "AbortError" : "TaskMirrorAnswerUnavailable" });
  await vi.advanceTimersByTimeAsync(0);
  if (mode === "canceled") controller.abort();
  await rejected;
  await vi.advanceTimersByTimeAsync(5000);
  expect(read).toHaveBeenCalledOnce();
});

it.each([5_000, 40_000])("waits for the original viewer through a %d ms throttle within the answer deadline", async (retryAfterMs) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const limited = new ApiError("Viewer lookup throttled", 429, undefined, retryAfterMs);
  const read = vi.fn().mockRejectedValueOnce(limited).mockResolvedValueOnce(answered);
  const pending = waitForTaskMirrorAnswer({ initial: offered, read, signal: new AbortController().signal });
  const outcome = retryAfterMs === 40_000
    ? expect(pending).rejects.toMatchObject({ name: "MirrorAnswerTimeout" })
    : expect(pending).resolves.toEqual(answer);
  await vi.advanceTimersByTimeAsync(Math.min(retryAfterMs, 30_000) - 1);
  expect(read).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  await outcome;
  expect(read).toHaveBeenCalledTimes(retryAfterMs === 40_000 ? 1 : 2);
});
