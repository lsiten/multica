// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { waitForMirrorStatus } from "./mirror-answer-wait";

afterEach(() => vi.useRealTimers());

const answer: RTCSessionDescriptionInit = { type: "answer", sdp: "viewer-answer" };

it("backs off when an older server returns a pending status immediately", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const attempts: number[] = [];
  const waiting = waitForMirrorStatus({
    signal: new AbortController().signal,
    read: async () => {
      attempts.push(performance.now());
      return attempts.length === 5 ? answer : undefined;
    },
    answerFrom: (status) => status,
  });

  await vi.advanceTimersByTimeAsync(4_100);

  await expect(waiting).resolves.toEqual(answer);
  expect(attempts).toEqual([0, 300, 900, 2_100, 4_100]);
});

it("starts the next wait as soon as the server's pending response arrives", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const first = Promise.withResolvers<RTCSessionDescriptionInit | undefined>();
  const read = vi.fn<() => Promise<RTCSessionDescriptionInit | undefined>>()
    .mockReturnValueOnce(first.promise)
    .mockResolvedValueOnce(answer);
  const waiting = waitForMirrorStatus({
    signal: new AbortController().signal,
    read,
    answerFrom: (status) => status,
  });

  await vi.advanceTimersByTimeAsync(10_000);
  expect(read).toHaveBeenCalledOnce();
  first.resolve(undefined);
  await vi.advanceTimersByTimeAsync(0);

  expect(read).toHaveBeenCalledTimes(2);
  await expect(waiting).resolves.toEqual(answer);
});

it("aborts the in-flight signaling read at the answer deadline", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const read = vi.fn((signal: AbortSignal) => new Promise<undefined>((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  }));
  const waiting = waitForMirrorStatus({ signal: new AbortController().signal, read, answerFrom: (status) => status });
  const rejected = expect(waiting).rejects.toMatchObject({ name: "MirrorAnswerTimeout" });
  await vi.advanceTimersByTimeAsync(30_000);
  await rejected;
  expect(read).toHaveBeenCalledOnce();
  expect(read.mock.calls[0]?.[0].aborted).toBe(true);
});

it("stops retrying temporary read failures at the original answer deadline", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const attempts: number[] = [];
  const read = vi.fn<(signal: AbortSignal) => Promise<RTCSessionDescriptionInit>>(async () => {
    attempts.push(performance.now());
    throw new TypeError("Connection lost");
  });
  const waiting = waitForMirrorStatus({ signal: new AbortController().signal, read, answerFrom: (status) => status });
  const rejected = expect(waiting).rejects.toMatchObject({ name: "MirrorAnswerTimeout" });
  await vi.advanceTimersByTimeAsync(60_000);
  await rejected;
  expect(attempts.slice(0, 5)).toEqual([0, 300, 900, 2_100, 4_100]);
  expect(attempts.at(-1)).toBe(28_100);
});
