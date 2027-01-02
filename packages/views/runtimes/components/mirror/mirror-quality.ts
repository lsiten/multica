import type { MirrorVideoProfile } from "@multica/core/types";

export type MirrorQualityMode = MirrorVideoProfile;
export type AdaptiveProfile = Exclude<MirrorVideoProfile, "auto" | "text">;
export const mirrorQualityModes = ["auto", "text", "clear", "smooth", "saver"] as const;

export function parseMirrorQualityMode(value: string | null): MirrorQualityMode {
  return mirrorQualityModes.find((mode) => mode === value) ?? "auto";
}

export function selectAdaptiveVideoProfile(input: {
  readonly current: AdaptiveProfile;
  readonly roundTripTimeMs: number | null | undefined;
  readonly packetLossPercent: number | null | undefined;
  readonly framesPerSecond: number | null | undefined;
  readonly receivedFramesPerSecond?: number;
  readonly targetFramesPerSecond: number | null | undefined;
}): AdaptiveProfile {
  const rtt = input.roundTripTimeMs ?? null;
  const loss = input.packetLossPercent ?? null;
  const fps = input.framesPerSecond ?? null;
  const target = input.targetFramesPerSecond ?? null;
  // A quiet desktop may deliver only a few frames. Compare decoding with
  // available input for downgrades, but require sustained throughput to upgrade.
  const available = Math.min(input.receivedFramesPerSecond ?? Infinity, target ?? 0);
  const decodingRatio = fps !== null && fps > 0 && available > 0 ? fps / available : null;
  if (loss !== null && loss >= 8) return "saver";
  if (decodingRatio !== null && decodingRatio < 1 / 3) return "saver";
  if (
    (rtt !== null && rtt > 180) ||
    (loss !== null && loss >= 3) ||
    (decodingRatio !== null && decodingRatio < 0.6)
  ) {
    return "smooth";
  }
  if (
    rtt !== null &&
    rtt <= 70 &&
    (loss === null || loss < 0.5) &&
    fps !== null && target !== null && target > 0 && fps >= target * 0.95
  ) {
    return "clear";
  }
  return input.current === "saver" && rtt !== null && rtt <= 100 && (loss ?? 0) < 1
    ? "smooth"
    : input.current;
}
