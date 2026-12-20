import { env, pipeline, LogitsProcessorList } from "@huggingface/transformers";
import { hasVoiceSignal } from "../voice-signal";
import { VoiceConfidence } from "../voice-confidence";

env.allowRemoteModels = false;
env.useBrowserCache = false;

/** Uses only the verified catalog folder supplied by the main process. */
export async function loadWhisper(dir: string) {
  const transcriber = await pipeline("automatic-speech-recognition", dir, {
    dtype: "q8",
    device: "cpu",
    local_files_only: true,
  });
  return async (samples: Float32Array, language: string) => {
    if (!hasVoiceSignal(samples)) throw new Error("no_speech");
    const confidence = new VoiceConfidence();
    const processors = new LogitsProcessorList();
    processors.push(confidence);
    const options = {
      ...(language === "auto" ? {} : { language }),
      task: "transcribe",
      chunk_length_s: 30,
      stride_length_s: 5,
      return_timestamps: false,
      logits_processor: processors,
      do_sample: false,
    };
    const result = await transcriber(samples, options);
    const text = (Array.isArray(result) ? result[0]?.text : result.text)?.trim();
    if (!text || !confidence.accepts(text)) throw new Error("unreliable_transcript");
    return text;
  };
}
