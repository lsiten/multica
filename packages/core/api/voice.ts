import { MAX_REMOTE_AUDIO_BYTES } from "../voice/contracts";
export { VoiceTranscriptSchema } from "../voice/contracts";

export async function voiceAudioPayload(recording: Blob, signal: AbortSignal, locale?: string) {
  signal.throwIfAborted();
  if (!recording.size || recording.size > MAX_REMOTE_AUDIO_BYTES) throw new Error("invalid_audio");
  const bytes = new Uint8Array(await recording.arrayBuffer());
  signal.throwIfAborted();
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return { mime_type: recording.type || "audio/webm", audio_base64: btoa(binary), ...(locale && locale !== "auto" ? { language: locale } : {}) };
}
