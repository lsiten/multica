import { z } from "zod";

export const MIRROR_FIRST_FRAME_KEYFRAME_DELAY_MS = 5_000;
export const MIRROR_DISCONNECT_FRAME_GRACE_MS = 2_500;

const RECOVERY_REQUEST_SAMPLES = 3;
const PLAYBACK_STALL_SAMPLES = 8;
const SAMPLE_INTERVAL_MS = 1000;
const STATS_TIMEOUT_MS = 2 * SAMPLE_INTERVAL_MS;

const counter = z.number().finite().nonnegative().optional();
const inboundVideo = z.object({
  type: z.literal("inbound-rtp"),
  kind: z.literal("video"),
  id: z.string(),
  timestamp: z.number().finite(),
  transportId: z.string().optional(),
  bytesReceived: counter,
  framesReceived: counter,
  framesDecoded: counter,
  frameWidth: z.number().int().positive().optional().catch(undefined),
  frameHeight: z.number().int().positive().optional().catch(undefined),
  jitter: counter.catch(undefined),
  packetsReceived: counter,
  packetsLost: z.number().finite().optional(),
});
const transport = z.object({
  type: z.literal("transport"),
  selectedCandidatePairId: z.string(),
});
const candidatePair = z.object({
  type: z.literal("candidate-pair"),
  state: z.literal("succeeded"),
  localCandidateId: z.string().optional(),
  remoteCandidateId: z.string().optional(),
  currentRoundTripTime: counter,
});
const iceCandidate = z.object({
  type: z.enum(["local-candidate", "remote-candidate"]),
  candidateType: z.enum(["host", "srflx", "prflx", "relay"]),
});
type VideoSample = z.infer<typeof inboundVideo>;

export interface MirrorVideoStats {
  readonly framesPerSecond: number | null;
  readonly receivedFramesPerSecond?: number;
  readonly decodedWidth?: number;
  readonly decodedHeight?: number;
  readonly jitterMs?: number;
  readonly bitsPerSecond: number | null;
  readonly packetLossPercent: number | null;
  readonly roundTripTimeMs: number | null;
  readonly candidateType: "host" | "srflx" | "prflx" | "relay" | null;
}

function difference(current: number | undefined, previous: number | undefined): number | null {
  if (current === undefined || previous === undefined || current < previous) return null;
  return current - previous;
}

type MirrorStatsReport = {
  readonly get: (id: string) => unknown;
  readonly values: () => Iterable<unknown>;
};
type MirrorPlaybackVisibility = {
  readonly visible: () => boolean;
  readonly subscribe: (reset: () => void, signal: AbortSignal) => void;
};

function measure(report: MirrorStatsReport, previous: VideoSample | null) {
  let sample: VideoSample | null = null;
  for (const value of report.values()) {
    const parsed = inboundVideo.safeParse(value);
    if (parsed.success) {
      sample = parsed.data;
      break;
    }
  }
  if (!sample) return { sample, stats: null };
  const selectedTransport = transport.safeParse(report.get(sample.transportId ?? ""));
  const selectedPair = selectedTransport.success
    ? candidatePair.safeParse(report.get(selectedTransport.data.selectedCandidatePairId))
    : null;
  const pair = selectedPair?.success ? selectedPair.data : null;
  const local = iceCandidate.safeParse(report.get(pair?.localCandidateId ?? ""));
  const remote = iceCandidate.safeParse(report.get(pair?.remoteCandidateId ?? ""));
  const localType = local.success && local.data.type === "local-candidate" ? local.data.candidateType : null;
  const remoteType = remote.success && remote.data.type === "remote-candidate" ? remote.data.candidateType : null;
  const candidateType = localType === "relay" || remoteType === "relay"
    ? "relay"
    : (remoteType === null ? null : localType);
  const roundTripTime = pair?.currentRoundTripTime;
  const stats: MirrorVideoStats = {
    ...(sample.frameWidth && sample.frameHeight && sample.framesDecoded
      ? { decodedWidth: sample.frameWidth, decodedHeight: sample.frameHeight }
      : {}),
    ...(sample.jitter !== undefined && { jitterMs: sample.jitter * 1000 }),
    framesPerSecond: null,
    bitsPerSecond: null,
    packetLossPercent: null,
    roundTripTimeMs: roundTripTime === undefined ? null : roundTripTime * 1000,
    candidateType,
  };
  if (!previous || previous.id !== sample.id || sample.timestamp <= previous.timestamp) {
    return { sample, stats };
  }
  const seconds = (sample.timestamp - previous.timestamp) / 1000;
  const bytes = difference(sample.bytesReceived, previous.bytesReceived);
  const frames = difference(sample.framesDecoded, previous.framesDecoded);
  const completeFrames = difference(sample.framesReceived, previous.framesReceived);
  const received = difference(sample.packetsReceived, previous.packetsReceived);
  const lost = difference(sample.packetsLost, previous.packetsLost);
  return {
    sample,
    receivingWithoutDecode: completeFrames !== null && completeFrames > 0 && frames === 0,
    noDecodeProgress: frames === 0,
    stats: {
      ...stats,
      bitsPerSecond: bytes === null ? null : (bytes * 8) / seconds,
      framesPerSecond: frames === null ? null : frames / seconds,
      ...(completeFrames !== null && { receivedFramesPerSecond: completeFrames / seconds }),
      packetLossPercent: received === null || lost === null || received + lost === 0
        ? null : (lost * 100) / (received + lost),
    },
  };
}

// Keep one previous sample and one pending request per viewer. Media statistics stay
// local and are discarded when that exact session closes or changes source.
export function observeMirrorVideoStats(
  peer: { readonly getStats: () => Promise<MirrorStatsReport> },
  signal: AbortSignal,
  callbacks: {
    readonly publish?: (stats: MirrorVideoStats | null) => void;
    readonly visibility?: MirrorPlaybackVisibility;
    readonly playback?: {
      readonly active: () => boolean;
      readonly sourceAdvancing: () => boolean;
      readonly presentationStalled?: () => boolean;
      readonly decodedFrame?: () => void;
      readonly probeIdle?: (idle: boolean, decoding: boolean) => void;
      readonly requestKeyframe: () => void;
      readonly stalled: () => void;
    };
  },
): void {
  let previous: VideoSample | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pendingSince: number | undefined;
  let statsTimedOut = false;
  let publishedStats = false;
  let previousPlaybackActive = false;
  let stalledSamples = 0;
  const resetPlayback = () => {
    previousPlaybackActive = false;
    stalledSamples = 0;
    callbacks.playback?.probeIdle?.(false, false);
  };
  const stop = () => {
    clearTimeout(timer);
    previous = null;
    callbacks.publish?.(null);
  };
  if (signal.aborted) return;
  signal.addEventListener("abort", stop, { once: true });
  if (callbacks.playback) {
    callbacks.visibility?.subscribe(resetPlayback, signal);
  }
  const observePlayback = (stalled: boolean, decoding: boolean, sourceAdvancing: boolean) => {
    if (signal.aborted) return;
    const playbackActive = (callbacks.visibility?.visible() ?? true) && callbacks.playback?.active() === true;
    stalledSamples = playbackActive && previousPlaybackActive && stalled
      ? stalledSamples + 1
      : 0;
    previousPlaybackActive = playbackActive;
    callbacks.playback?.probeIdle?.(playbackActive && !decoding && !sourceAdvancing, playbackActive && decoding);
    if (stalledSamples === RECOVERY_REQUEST_SAMPLES || stalledSamples === 2 * RECOVERY_REQUEST_SAMPLES) {
      callbacks.playback?.requestKeyframe();
    }
    if (stalledSamples === PLAYBACK_STALL_SAMPLES) callbacks.playback?.stalled();
  };
  const observeWithoutStats = () => {
    const sourceAdvancing = callbacks.playback?.sourceAdvancing() === true;
    observePlayback(sourceAdvancing && callbacks.playback?.presentationStalled?.() === true, false, sourceAdvancing);
  };
  const collect = async () => {
    pendingSince = Date.now();
    try {
      const report = await peer.getStats();
      if (signal.aborted || statsTimedOut) return;
      const measured = measure(report, previous);
      previous = measured.sample;
      const decoding = (measured.stats?.framesPerSecond ?? 0) > 0;
      if (decoding) callbacks.playback?.decodedFrame?.();
      publishedStats = measured.stats !== null;
      callbacks.publish?.(measured.stats);
      const sourceAdvancing = callbacks.playback?.sourceAdvancing() === true;
      // RTP bytes can still arrive while complete receiver frame counters are stalled.
      observePlayback(measured.receivingWithoutDecode === true ||
        (measured.noDecodeProgress === true && sourceAdvancing) ||
        (decoding && callbacks.playback?.presentationStalled?.() === true), decoding, sourceAdvancing);
    } catch (error) {
      if (signal.aborted || statsTimedOut) return;
      previous = null;
      publishedStats = false;
      callbacks.publish?.(null);
      observeWithoutStats();
      console.warn("Mirror video statistics unavailable", {
        name: error instanceof Error || (typeof DOMException !== "undefined" && error instanceof DOMException)
          ? error.name
          : "unknown",
      });
    } finally {
      pendingSince = undefined;
      statsTimedOut = false;
    }
  };
  const poll = () => {
    if (pendingSince === undefined) {
      void collect();
    } else if (Date.now() - pendingSince >= STATS_TIMEOUT_MS) {
      // getStats cannot be canceled. Ignore the late report and keep one request in flight.
      if (!statsTimedOut) {
        statsTimedOut = true;
        previous = null;
        if (publishedStats) callbacks.publish?.(null);
        publishedStats = false;
      }
      observeWithoutStats();
    }
    if (!signal.aborted) timer = setTimeout(poll, SAMPLE_INTERVAL_MS);
  };
  poll();
}
