import { z } from "zod";
import { parseWithFallback } from "../api/schema";

export const runtimeVoicePhase = z.enum([
  "ready", "busy", "downloading", "loading", "failed", "configured", "unconfigured",
  "unavailable", "offline", "upgrade_required", "unknown",
]);
const schema = z.object({
  phase: runtimeVoicePhase.catch("unknown"),
  percent: z.number().int().min(0).max(100).optional().catch(undefined),
});

export type RuntimeVoicePhase = z.infer<typeof runtimeVoicePhase>;

export function parseRuntimeVoiceStatus(raw: unknown) {
  return parseWithFallback<z.infer<typeof schema>>(raw, schema, { phase: "unknown" }, { endpoint: "runtime voice status" });
}
