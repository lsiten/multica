import { z } from "zod";

/**
 * How a press of the mic (or the voice shortcut) starts a recording.
 * - auto: a tap toggles dictation, holding talks until release
 * - toggle: every press toggles
 * - hold: record only while held
 */
export type VoiceActivation = "auto" | "toggle" | "hold";

/**
 * Languages a model can be told to expect, for models that take a hint;
 * "auto" lets the model detect.
 */
export const VOICE_LANGUAGES = ["auto", "zh", "en", "ja", "ko", "yue", "es", "fr", "ru", "pt"] as const;
export type VoiceLanguage = (typeof VOICE_LANGUAGES)[number];

export const MAX_VOCABULARY_WORDS = 40;
export const MAX_VOCABULARY_WORD_LENGTH = 40;

export const runtimeVoicePhase = z.enum([
  "ready",
  "busy",
  "downloading",
  "loading",
  "failed",
  "configured",
  "unconfigured",
  "unavailable",
  "offline",
  "upgrade_required",
  "unknown",
]);
export const RuntimeVoiceStatusSchema = z.object({
  phase: runtimeVoicePhase.catch("unknown"),
  languages: z.array(z.string()).optional().catch(undefined),
  percent: z.number().int().min(0).max(100).optional().catch(undefined),
});

export type RuntimeVoiceStatus = z.infer<typeof RuntimeVoiceStatusSchema>;
export type RuntimeVoicePhase = z.infer<typeof runtimeVoicePhase>;

export const VoiceTranscriptSchema = z.object({
  text: z
    .string()
    .trim()
    .min(1)
    .max(16 * 1024),
});
export const MAX_REMOTE_AUDIO_BYTES = 512 * 1024;
