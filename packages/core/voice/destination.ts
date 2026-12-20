import type { AgentRuntime } from "../types/agent";
import type { RuntimeVoiceStatus } from "../types/runtime-voice-status";

export const AGENT_VOICE = "agent";
export const DEVICE_VOICE = "device";
export const DEFAULT_WEB_VOICE = [AGENT_VOICE] as const;
export const DEFAULT_DESKTOP_VOICE = [DEVICE_VOICE] as const;

export function voicePreferenceKey(accountId: string, wsId: string) {
  return JSON.stringify([accountId, wsId]);
}

export type VoiceHost = Pick<AgentRuntime, "workspace_id" | "id" | "status" | "metadata" | "daemon_id">;
export type VoiceDestination =
  | { kind: "device" }
  | { kind: "runtime"; runtimeId: string; followAgent: boolean; phase: "ready" | "configured" }
  | { kind: "unavailable"; reason: RuntimeVoiceStatus["phase"] | "pending" | "language" };

export function voiceHostPhase(
  host: VoiceHost,
  language: string,
): "offline" | "upgrade_required" | "language" | null {
  if (host.status !== "online" || !host.daemon_id) return "offline";
  const caps = host.metadata.capabilities;
  if (!Array.isArray(caps) || !caps.includes("voice-transcription-v1") || !caps.includes("voice-status-v1"))
    return "upgrade_required";
  if (language !== "auto" && !caps.includes("voice-locale-v1")) return "language";
  if ((language === "pt" || language === "yue") && !caps.includes("voice-locale-v2")) return "language";
  return null;
}

/** Never add implicit hosts. A pending preferred host must settle before a fallback is selected. */
export function resolveVoiceDestination(input: {
  workspaceId: string;
  order: readonly string[];
  explicit?: string;
  agentRuntimeId?: string;
  deviceAvailable: boolean;
  deviceReady: boolean;
  /** A missing inventory is not a negative result. Only fall through after discovery settles. */
  deviceResolved?: boolean;
  offerLocalSetup?: boolean;
  hostsResolved?: boolean;
  deviceLanguageUnsupported?: boolean;
  hosts: readonly VoiceHost[];
  statuses: ReadonlyMap<string, RuntimeVoiceStatus>;
  language: string;
}): VoiceDestination {
  const seen = new Set<string>();
  const candidates = input.explicit ? [input.explicit] : input.order;
  let firstFailure: VoiceDestination | undefined;
  for (const entry of candidates) {
    if (entry === DEVICE_VOICE) {
      if (input.deviceAvailable && !input.deviceReady && !input.deviceResolved) {
        return { kind: "unavailable", reason: "pending" };
      }
      if (input.deviceLanguageUnsupported) {
        firstFailure ??= { kind: "unavailable", reason: "language" };
        continue;
      }
      if (input.deviceAvailable && (input.deviceReady || (input.offerLocalSetup && candidates.length === 1)))
        return { kind: "device" };
      firstFailure ??= { kind: "unavailable", reason: "unconfigured" };
      continue;
    }
    const runtimeId = entry === AGENT_VOICE ? input.agentRuntimeId : entry;
    if (!runtimeId || seen.has(runtimeId)) continue;
    seen.add(runtimeId);
    const host = input.hosts.find((item) => item.id === runtimeId && item.workspace_id === input.workspaceId);
    if (!host && !input.hostsResolved) return { kind: "unavailable", reason: "pending" };
    const blocked = host ? voiceHostPhase(host, input.language) : "unavailable";
    if (blocked) {
      firstFailure ??= { kind: "unavailable", reason: blocked };
      continue;
    }
    const status = input.statuses.get(runtimeId);
    if (!status) return { kind: "unavailable", reason: "pending" };
    if (status.phase !== "ready" && status.phase !== "configured") {
      firstFailure ??= { kind: "unavailable", reason: status.phase };
      continue;
    }
    if (input.language !== "auto" && status.languages?.length && !status.languages.includes(input.language)) {
      firstFailure ??= { kind: "unavailable", reason: "language" };
      continue;
    }
    return { kind: "runtime", runtimeId, followAgent: entry === AGENT_VOICE, phase: status.phase };
  }
  return firstFailure ?? { kind: "unavailable", reason: "unconfigured" };
}
