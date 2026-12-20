import { parseWithFallback } from "../api/schema";
import { RuntimeVoiceStatusSchema, type RuntimeVoiceStatus } from "../voice/contracts";
export { runtimeVoicePhase, type RuntimeVoicePhase, type RuntimeVoiceStatus } from "../voice/contracts";

export function parseRuntimeVoiceStatus(raw: unknown) {
  return parseWithFallback<RuntimeVoiceStatus>(raw, RuntimeVoiceStatusSchema, { phase: "unknown" }, { endpoint: "runtime voice status" });
}
