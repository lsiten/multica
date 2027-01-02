// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { observeMirrorVideoStats, type MirrorVideoStats } from "./video-stats";

function report(
  input: { timestamp: number; bytesReceived?: number; framesDecoded?: number; framesReceived?: number; frameWidth?: number; frameHeight?: number; jitter?: number; packetsReceived?: number; packetsLost?: number; id?: string },
  candidates: { readonly local: string; readonly remote?: string } = { local: "relay", remote: "host" },
) {
  return new Map<string, unknown>([
    ["video", { type: "inbound-rtp", kind: "video", id: "video", transportId: "transport", ...input }],
    ["transport", { type: "transport", selectedCandidatePairId: "selected" }],
    ["selected", { type: "candidate-pair", state: "succeeded", localCandidateId: "local", remoteCandidateId: "remote", currentRoundTripTime: 0.025 }],
    ["local", { type: "local-candidate", candidateType: candidates.local }],
    ["remote", candidates.remote === undefined ? undefined : { type: "remote-candidate", candidateType: candidates.remote }],
    ["unselected", { type: "candidate-pair", state: "succeeded", remoteCandidateId: "unused-relay", currentRoundTripTime: 9 }],
    ["unused-relay", { type: "remote-candidate", candidateType: "relay" }],
  ]);
}

afterEach(() => { vi.useRealTimers(); });

it("reports only decoded frame dimensions and distinguishes arrivals from decoding", async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const publish = vi.fn<(stats: MirrorVideoStats | null) => void>();
  const frames = { frameWidth: 1280, frameHeight: 536 };
  const peer = { getStats: vi.fn<() => Promise<RTCStatsReport>>()
    .mockResolvedValueOnce(report({ timestamp: 0, ...frames, framesReceived: 1, framesDecoded: 0 }))
    .mockResolvedValueOnce(report({ timestamp: 1000, ...frames, framesReceived: 13, framesDecoded: 8, jitter: 0.012 }))
    .mockResolvedValueOnce(report({ timestamp: 2000, ...frames, frameHeight: 0, framesReceived: 13, framesDecoded: 8 })) };
  observeMirrorVideoStats(peer, controller.signal, { publish });
  await vi.advanceTimersByTimeAsync(0);
  expect(publish.mock.lastCall?.[0]?.decodedWidth).toBeUndefined();
  await vi.advanceTimersByTimeAsync(1000);
  expect(publish.mock.lastCall?.[0]).toMatchObject({
    decodedWidth: 1280, decodedHeight: 536, framesPerSecond: 8, receivedFramesPerSecond: 12, jitterMs: 12,
  });
  await vi.advanceTimersByTimeAsync(1000);
  expect(publish.mock.lastCall?.[0]?.decodedWidth).toBeUndefined();
  expect(publish.mock.lastCall?.[0]?.framesPerSecond).toBe(0);
  controller.abort();
});

it.each([
  { local: "host", remote: "relay", expected: "relay" },
  { local: "relay", remote: "host", expected: "relay" },
  { local: "host", remote: "srflx", expected: "host" },
  { local: "host", remote: undefined, expected: null },
  { local: "relay", remote: undefined, expected: "relay" },
])("reports $expected for the selected $local and $remote candidates", async ({ local, remote, expected }) => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const publish = vi.fn<(stats: MirrorVideoStats | null) => void>();
  const peer = { getStats: vi.fn<() => Promise<RTCStatsReport>>()
    .mockResolvedValue(report({ timestamp: 1000 }, { local, ...(remote === undefined ? {} : { remote }) })) };

  observeMirrorVideoStats(peer, controller.signal, { publish });
  await vi.advanceTimersByTimeAsync(0);

  expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ candidateType: expected }));
  controller.abort();
});

it("reports received bitrate, decoded frames, interval loss and the selected transport RTT", async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const publish = vi.fn<(stats: MirrorVideoStats | null) => void>();
  const peer = { getStats: vi.fn<() => Promise<RTCStatsReport>>()
    .mockResolvedValueOnce(report({ timestamp: 1000, bytesReceived: 1000, framesDecoded: 10, packetsReceived: 100, packetsLost: 2 }))
    .mockResolvedValue(report({ timestamp: 3000, bytesReceived: 501000, framesDecoded: 50, packetsReceived: 198, packetsLost: 4 })) };
  observeMirrorVideoStats(peer, controller.signal, { publish });
  await vi.advanceTimersByTimeAsync(1000);
  expect(publish).toHaveBeenLastCalledWith({ framesPerSecond: 20, bitsPerSecond: 2_000_000, packetLossPercent: 2, roundTripTimeMs: 25, candidateType: "relay" });
  controller.abort();
});

it("resets rates across stream identity or counter resets and keeps missing metrics unknown", async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const publish = vi.fn<(stats: MirrorVideoStats | null) => void>();
  const peer = { getStats: vi.fn<() => Promise<RTCStatsReport>>()
    .mockResolvedValueOnce(report({ timestamp: 1000, bytesReceived: 10000, framesDecoded: 10 }))
    .mockResolvedValueOnce(report({ timestamp: 2000, bytesReceived: 100, framesDecoded: 1 }))
    .mockResolvedValueOnce(report({ timestamp: 3000, bytesReceived: 10000, framesDecoded: 100, id: "new-stream" }))
    .mockResolvedValue(report({ timestamp: 4000, id: "new-stream" })) };
  observeMirrorVideoStats(peer, controller.signal, { publish });
  for (let sample = 0; sample < 3; sample++) {
    await vi.advanceTimersByTimeAsync(1000);
    expect(publish).toHaveBeenLastCalledWith({ framesPerSecond: null, bitsPerSecond: null, packetLossPercent: null, roundTripTimeMs: 25, candidateType: "relay" });
  }
  controller.abort();
});

it("never overlaps pending requests or publishes a delayed sample after session close", async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const publish = vi.fn<(stats: MirrorVideoStats | null) => void>();
  const pending = Promise.withResolvers<RTCStatsReport>();
  const peer = { getStats: vi.fn(() => pending.promise) };
  observeMirrorVideoStats(peer, controller.signal, { publish });
  await vi.advanceTimersByTimeAsync(10_000);
  expect(peer.getStats).toHaveBeenCalledTimes(1);
  controller.abort();
  pending.resolve(report({ timestamp: 1000, bytesReceived: 100, framesDecoded: 1 }));
  await vi.advanceTimersByTimeAsync(10_000);
  expect(publish.mock.calls).toEqual([[null]]);
  expect(peer.getStats).toHaveBeenCalledTimes(1);
});

it("clears an overdue sample and resumes statistics with a fresh baseline when the request settles", async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const publish = vi.fn<(stats: MirrorVideoStats | null) => void>();
  const pending = Promise.withResolvers<RTCStatsReport>();
  const peer = { getStats: vi.fn<() => Promise<RTCStatsReport>>()
    .mockResolvedValueOnce(report({ timestamp: 1000, framesDecoded: 10 }))
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValue(report({ timestamp: 4000, framesDecoded: 40 })) };
  observeMirrorVideoStats(peer, controller.signal, { publish });
  await vi.advanceTimersByTimeAsync(3000);
  expect(publish).toHaveBeenLastCalledWith(null);
  expect(peer.getStats).toHaveBeenCalledTimes(2);
  pending.resolve(report({ timestamp: 2000, framesDecoded: 20 }));
  await vi.advanceTimersByTimeAsync(0);
  expect(publish).toHaveBeenLastCalledWith(null);
  await vi.advanceTimersByTimeAsync(1000);
  expect(peer.getStats).toHaveBeenCalledTimes(3);
  expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ framesPerSecond: null, candidateType: "relay" }));
  controller.abort();
});

it("clears unavailable statistics and resumes with a fresh counter baseline", async () => {
  vi.useFakeTimers();
  const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const controller = new AbortController();
  const publish = vi.fn<(stats: MirrorVideoStats | null) => void>();
  const peer = { getStats: vi.fn<() => Promise<RTCStatsReport>>()
    .mockResolvedValueOnce(report({ timestamp: 1000, bytesReceived: 1000, framesDecoded: 10 }))
    .mockRejectedValueOnce(new DOMException("peer unavailable", "InvalidStateError"))
    .mockResolvedValue(report({ timestamp: 5000, bytesReceived: 9000, framesDecoded: 50 })) };
  observeMirrorVideoStats(peer, controller.signal, { publish });
  await vi.advanceTimersByTimeAsync(1000);
  expect(publish).toHaveBeenLastCalledWith(null);
  await vi.advanceTimersByTimeAsync(1000);
  expect(publish).toHaveBeenLastCalledWith({ framesPerSecond: null, bitsPerSecond: null, packetLossPercent: null, roundTripTimeMs: 25, candidateType: "relay" });
  expect(warning).toHaveBeenCalledWith("Mirror video statistics unavailable", { name: "InvalidStateError" });
  controller.abort();
  warning.mockRestore();
});
