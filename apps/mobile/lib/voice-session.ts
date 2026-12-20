/** The recorder and the transcription target belong to one foreground session. */
export interface VoiceCapture {
  open(): Promise<void>;
  prepare(): Promise<void>;
  record(): void;
  pause(): void;
  duration(): number;
  take(discard: boolean): Promise<string>;
  close(): Promise<void>;
}

export interface VoiceSegment {
  audio: string;
  sequence: number;
  start: number;
  end: number;
  transcript?: string;
}

export interface VoiceSink {
  label: string;
  meeting: boolean;
  begin?(): Promise<void>;
  transcribe(audio: string, signal: AbortSignal): Promise<string>;
  append(text: string, segment: VoiceSegment, signal: AbortSignal): Promise<void>;
  finish?(partial: boolean, time: number, signal: AbortSignal): Promise<void>;
  cancel?(): Promise<void>;
}

type Phase = "starting" | "recording" | "paused" | "transcribing" | "failed" | "idle";
export type VoiceSnapshot = {
  phase: Phase;
  elapsed: number;
  label: string;
  error?: "permission" | "recordError" | "tooLarge" | "transcriptionFailed" | "noSpeech" | "busy" | "cancelFailed";
  canRetry?: boolean;
  canKeep?: boolean;
};
export const initialVoice: VoiceSnapshot = { phase: "idle", elapsed: 0, label: "" };
let owner: VoiceSession | null = null;

export class VoiceSession {
  private readonly controller = new AbortController();
  private state: VoiceSnapshot = initialVoice;
  private queue: VoiceSegment[] = [];
  private saving: Promise<void> = Promise.resolve();
  private pending: Promise<void> = Promise.resolve();
  private timer?: ReturnType<typeof setInterval>;
  private next = 0;
  private saved = 0;
  private elapsed = 0;
  private cutting = false;
  private stopping = false;
  private broken = false;
  private committed = false;
  private active = false;
  private suspended = false;
  private partial = false;
  private awaitingCancel = false;
  private cancelling?: Promise<boolean>;
  private detached = false;

  constructor(
    private capture: VoiceCapture,
    private sink: VoiceSink,
    private onChange: (state: VoiceSnapshot) => void,
  ) {}

  get isRecording() {
    return this.state.phase === "recording";
  }
  private get signal() {
    return this.controller.signal;
  }
  private publish(patch: Partial<VoiceSnapshot>) {
    if (this.signal.aborted) return;
    this.state = { ...this.state, ...patch };
    this.onChange(this.state);
  }
  private run(work: () => Promise<void>) {
    this.pending = this.pending
      .then(async () => {
        if (!this.signal.aborted) await work();
      })
      .catch((error: unknown) => this.failure(error, false));
    return this.pending;
  }
  private failure(error: unknown, retryable: boolean) {
    if (this.signal.aborted) return;
    this.broken = true;
    if (this.active) {
      try {
        this.capture.pause();
      } catch {
        /* The OS may have interrupted recording. */
      }
    }
    const reason = error instanceof Error ? error.message : "";
    this.publish({
      phase: "failed",
      canRetry: retryable && !["no_speech", "unreliable_transcript"].includes(reason),
      canKeep: this.sink.meeting && this.saved > 0,
      error:
        reason === "permission" || reason === "tooLarge"
          ? reason
          : ["no_speech", "unreliable_transcript"].includes(reason)
            ? "noSpeech"
            : retryable
              ? "transcriptionFailed"
              : "recordError",
    });
  }

  start() {
    if (owner || this.signal.aborted) {
      this.publish({ phase: "failed", error: "busy" });
      return Promise.resolve();
    }
    owner = this;
    this.publish({ phase: "starting", label: this.sink.label });
    return this.run(async () => {
      await this.capture.open();
      if (this.signal.aborted) return;
      await this.sink.begin?.();
      if (this.signal.aborted) return;
      await this.prepare();
      if (!this.signal.aborted) this.timer = setInterval(() => this.tick(), 200);
    });
  }
  private async prepare() {
    if (this.suspended) {
      this.publish({ phase: "paused" });
      return;
    }
    await this.capture.prepare();
    if (this.signal.aborted || this.broken) return;
    if (this.suspended) {
      await this.capture.take(true);
      this.publish({ phase: "paused" });
      return;
    }
    this.capture.record();
    this.active = true;
    this.publish({ phase: "recording" });
  }
  private tick() {
    if (
      this.signal.aborted ||
      this.suspended ||
      this.state.phase !== "recording" ||
      this.cutting ||
      this.stopping
    )
      return;
    try {
      const elapsed = this.capture.duration();
      this.publish({ elapsed: this.elapsed + elapsed });
      if (elapsed < (this.sink.meeting ? 15000 : 60000)) return;
      if (!this.sink.meeting) {
        void this.stop();
        return;
      }
      this.cutting = true;
      void this.run(async () => {
        try {
          await this.cut();
          if (!this.stopping && !this.broken && !this.signal.aborted) await this.prepare();
        } finally {
          this.cutting = false;
        }
      });
    } catch (error) {
      this.failure(error, false);
    }
  }
  private async cut() {
    if (!this.active) return;
    const duration = this.capture.duration();
    const audio = await this.capture.take(duration < 150);
    this.active = false;
    if (this.signal.aborted || !audio) return;
    this.queue.push({ audio, start: this.elapsed, end: this.elapsed + duration, sequence: this.next++ });
    this.elapsed += duration;
    this.drain();
  }
  private drain() {
    this.saving = this.saving
      .then(async () => {
        while (this.queue.length && !this.signal.aborted && !this.broken) {
          const clip = this.queue[0]!;
          try {
            clip.transcript ??= await this.sink.transcribe(clip.audio, this.signal);
            if (this.signal.aborted) return;
            if (!clip.transcript.trim()) throw new Error("no_speech");
            await this.sink.append(clip.transcript, clip, this.signal);
            this.saved++;
          } catch (error) {
            if (!this.sink.meeting || !(error instanceof Error && error.message === "no_speech"))
              throw error;
          }
          this.queue.shift();
        }
      })
      .catch((error: unknown) => this.failure(error, true));
  }
  // Backgrounding never selects a different machine or restarts the mic.
  // Close the current native clip and keep pending uploads on the same queue.
  suspend() {
    if (!this.sink.meeting) return this.cancel();
    if (this.suspended || this.stopping || this.signal.aborted || owner !== this) return this.pending;
    this.suspended = true;
    return this.run(async () => {
      if (this.active) {
        if (this.state.phase === "recording") {
          try {
            this.capture.pause();
          } catch {
            /* The OS may have paused it first. */
          }
        }
        await this.cut();
      }
      if (!this.broken && !this.stopping) this.publish({ phase: "paused", elapsed: this.elapsed });
      await this.saving;
    });
  }
  pause() {
    return this.run(async () => {
      if (this.broken || this.stopping) return;
      if (this.suspended && this.state.phase === "paused") {
        this.suspended = false;
        await this.prepare();
        return;
      }
      if (!this.active) return;
      if (this.state.phase === "paused") {
        this.capture.record();
        this.publish({ phase: "recording" });
      } else {
        this.capture.pause();
        this.publish({ phase: "paused" });
      }
    });
  }
  stop() {
    if (this.stopping || this.broken) return this.pending;
    this.stopping = true;
    return this.run(async () => {
      if (this.broken) return;
      this.publish({ phase: "transcribing" });
      await this.cut();
      await this.complete();
    });
  }
  private async complete() {
    await this.saving;
    if (this.broken || this.signal.aborted) return;
    if (!this.saved) {
      this.failure(new Error("no_speech"), false);
      return;
    }
    try {
      await this.sink.finish?.(this.partial, this.elapsed, this.signal);
      if (this.signal.aborted) return;
      this.committed = true;
      await this.cleanup();
    } catch (error) {
      this.failure(error, true);
    }
  }
  retry() {
    if (this.awaitingCancel) return this.cancel();
    if (!this.broken || !this.state.canRetry) return Promise.resolve();
    this.broken = false;
    this.publish({ phase: "transcribing", error: undefined, canRetry: false, canKeep: false });
    return this.run(async () => {
      this.drain();
      await this.saving;
      if (this.broken || this.signal.aborted) return;
      if (this.stopping) {
        await this.cut();
        await this.complete();
      } else {
        if (this.active) this.publish({ phase: "paused" });
        else await this.prepare();
      }
    });
  }
  keepPartial() {
    if (!this.broken || !this.saved || !this.sink.meeting) return Promise.resolve();
    this.stopping = true;
    this.partial = true;
    this.broken = false;
    this.publish({ phase: "transcribing", error: undefined, canRetry: false, canKeep: false });
    return this.run(async () => {
      this.queue = [];
      if (this.active) await this.capture.take(true);
      this.active = false;
      await this.complete();
    });
  }
  interrupt() {
    if (owner !== this || this.stopping) return;
    if (this.sink.meeting) void this.suspend();
    else if (this.active) this.failure(new Error("interrupted"), false);
  }
  cancel(discardMeeting = true): Promise<boolean> {
    if (!discardMeeting) this.detached = true;
    if (this.cancelling) return this.cancelling;
    this.cancelling = this.discard(discardMeeting).finally(() => { this.cancelling = undefined; });
    return this.cancelling;
  }

  private async discard(discardMeeting: boolean) {
    const discard = this.awaitingCancel || (owner === this && !this.committed);
    if (!this.signal.aborted) {
      this.controller.abort();
      clearInterval(this.timer);
      if (this.active) {
        try {
          this.capture.pause();
        } catch {
          /* The native recorder may already have stopped. */
        }
      }
      await this.pending;
      await this.releaseCapture();
    }
    if (discard && discardMeeting && !this.detached && !this.committed && this.sink.cancel) {
      this.state = { ...this.state, phase: "transcribing", canRetry: false, canKeep: false, error: undefined };
      this.onChange(this.state);
      try {
        await this.sink.cancel();
      } catch {
        if (!this.detached) {
          // Keep the sink (and its original meeting id) until the server
          // acknowledges a terminal state. Never reopen the microphone.
          this.awaitingCancel = true;
          this.state = { ...this.state, phase: "failed", canRetry: true, error: "cancelFailed" };
          this.onChange(this.state);
          return false;
        }
      }
    }
    this.awaitingCancel = false;
    this.state = initialVoice;
    this.onChange(initialVoice);
    return true;
  }

  private async cleanup() {
    await this.releaseCapture();
    this.onChange(initialVoice);
  }
  private async releaseCapture() {
    clearInterval(this.timer);
    this.queue = [];
    if (owner === this) {
      await this.capture.close().catch(() => {});
      owner = null;
    }
    this.controller.abort();
  }
}
