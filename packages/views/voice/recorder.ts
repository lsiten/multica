import { prepareDictationVolume, type DictationVolumeMeter } from "./dictation-volume";
/**
 * One microphone recording: open the device, record, meter the level, and
 * hand back the clip. Knows nothing about composers or transcription.
 */
import {
  VoiceRecorderError,
  type VoiceClip,
  type VoiceMeter,
  type VoiceRecorder,
  type VoiceRecorderFailure,
} from "@multica/core/voice";

/** The recording stops itself here; Desktop's engine accepts a little more. */
const MAX_RECORDING_MS = 120_000;
/** Shorter clips, or clips that never rise above the noise floor, are not sent. */
const MIN_RECORDING_MS = 400;
const SPEECH_LEVEL = 0.04;
/** Enough history to fill a full-width strip at the waveform's 5 px pitch. */
const LEVEL_HISTORY = 288;
export const METER_INTERVAL_MS = 50;

const MIME_TYPES = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"];

export function voiceInputSupported(): boolean {
  return (
    typeof navigator !== "undefined" &&
    typeof navigator.mediaDevices?.getUserMedia === "function" &&
    typeof MediaRecorder !== "undefined"
  );
}

function failureOf(err: unknown): VoiceRecorderFailure {
  const name = err instanceof DOMException || err instanceof Error ? err.name : "";
  if (name === "NotAllowedError" || name === "SecurityError" || name === "PermissionDeniedError") {
    return "permission-denied";
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError") return "no-microphone";
  return "failed";
}

export async function openMicrophone(deviceId: string | null): Promise<MediaStream> {
  // Noise suppression and gain control are tuned for calls; they smear
  // consonants and pump the level, which costs recognition accuracy.
  const base = { echoCancellation: true, noiseSuppression: false, autoGainControl: false };
  if (deviceId) {
    try {
      return await navigator.mediaDevices.getUserMedia({ audio: { ...base, deviceId: { exact: deviceId } } });
    } catch (err) {
      // The saved device was unplugged: fall back to the system default.
      const name = err instanceof Error ? err.name : "";
      if (name !== "OverconstrainedError" && name !== "NotFoundError") throw err;
    }
  }
  return navigator.mediaDevices.getUserMedia({ audio: base });
}

export class Recording implements VoiceRecorder {
  private stream: MediaStream | null = null;
  private recorder: MediaRecorder | null = null;
  private meter: DictationVolumeMeter | null = null;
  private chunks: Blob[] = [];
  private startedAt = 0;
  private peak = 0;
  private timer: number | null = null;
  private closed = false;
  private pausedAt: number | null = null;
  private limitTimer: number | null = null;
  private levels: number[] = [];

  constructor(
    private readonly onMeter: (meter: VoiceMeter) => void,
    private readonly onLimit: () => void,
    private readonly remote = false,
  ) {}

  /** Resolves once audio is flowing; rejects with a VoiceRecorderError. */
  async start(deviceId: string | null): Promise<void> {
    let stream: MediaStream;
    this.meter = prepareDictationVolume((level) => {
      if (this.closed || this.pausedAt !== null || !this.stream) return;
      if (level === null) { this.peak = 1; return; }
      this.peak = Math.max(this.peak, level);
      this.levels = [...this.levels.slice(-(LEVEL_HISTORY - 1)), level];
    });
    try {
      stream = await openMicrophone(deviceId);
    } catch (err) {
      this.release();
      throw new VoiceRecorderError(failureOf(err));
    }
    if (this.closed) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    this.stream = stream;
    const mimeType = MIME_TYPES.find((type) => MediaRecorder.isTypeSupported(type));
    try {
      this.recorder = new MediaRecorder(stream, {
        ...(mimeType ? { mimeType } : {}),
        ...(this.remote ? { audioBitsPerSecond: 48_000 } : {}),
      });
    } catch {
      this.release();
      throw new VoiceRecorderError("failed");
    }
    this.recorder.ondataavailable = (event) => {
      if (this.closed) return;
      if (event.data.size > 0) this.chunks.push(event.data);
      if (this.remote && this.chunks.reduce((size, chunk) => size + chunk.size, 0) >= 480 * 1024) this.onLimit();
    };
    try {
      this.recorder.start(250);
    } catch {
      this.release();
      throw new VoiceRecorderError("failed");
    }
    this.startedAt = performance.now();
    this.scheduleLimit();
    this.startMeter(stream);
  }

  private scheduleLimit() {
    const remaining = (this.remote ? 60_000 : MAX_RECORDING_MS) - (performance.now() - this.startedAt);
    this.limitTimer = window.setTimeout(this.onLimit, Math.max(0, remaining));
  }

  pause(paused: boolean) {
    const recorder = this.recorder;
    if (!recorder || recorder.state === "inactive") return;
    if (paused && this.pausedAt === null) {
      recorder.pause();
      this.pausedAt = performance.now();
      if (this.limitTimer !== null) window.clearTimeout(this.limitTimer);
      this.onMeter({ levels: [], elapsedMs: this.pausedAt - this.startedAt });
    } else if (!paused && this.pausedAt !== null) {
      recorder.resume();
      this.startedAt += performance.now() - this.pausedAt;
      this.pausedAt = null;
      this.scheduleLimit();
    }
    this.stream?.getAudioTracks().forEach((track) => { track.enabled = !paused; });
  }

  private startMeter(stream: MediaStream) {
    this.meter?.connect(stream);
    this.timer = window.setInterval(() => {
      if (this.pausedAt !== null) return;
      this.onMeter({ levels: this.levels, elapsedMs: performance.now() - this.startedAt });
    }, METER_INTERVAL_MS);
  }

  /** Stop and return the clip. */
  finish(): Promise<VoiceClip> {
    const recorder = this.recorder;
    const durationMs = (this.pausedAt ?? performance.now()) - this.startedAt;
    const heardSpeech = durationMs >= MIN_RECORDING_MS && (!this.levels.length || this.peak >= SPEECH_LEVEL);
    return new Promise((resolve) => {
      const done = () => {
        const type = recorder?.mimeType || this.chunks[0]?.type || "audio/webm";
        const blob = new Blob(this.chunks, { type });
        this.release();
        resolve({ blob, durationMs, heardSpeech: heardSpeech && blob.size > 0 });
      };
      if (!recorder || recorder.state === "inactive") {
        done();
        return;
      }
      recorder.onstop = done;
      recorder.stop();
    });
  }

  /** Stop without keeping anything. Safe to call at any point, repeatedly. */
  discard() {
    this.closed = true;
    if (this.recorder && this.recorder.state !== "inactive") {
      this.recorder.onstop = null;
      this.recorder.stop();
    }
    this.chunks = [];
    this.release();
  }

  private release() {
    this.closed = true;
    if (this.limitTimer !== null) window.clearTimeout(this.limitTimer);
    if (this.timer !== null) window.clearInterval(this.timer);
    this.timer = null;
    this.stream?.getTracks().forEach((track) => track.stop());
    this.stream = null;
    this.meter?.close();
    this.meter = null;
  }
}
