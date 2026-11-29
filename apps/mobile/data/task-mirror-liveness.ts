const IDLE_DELAY_MS = 6000;
const ACK_TIMEOUT_MS = 4000;
const SUCCESS_DELAY_MS = 20_000;
const STATUS_TIMEOUT_MS = 3000;

export type TaskMirrorPlaybackStatus = "unknown" | "transport_failed" | "terminal";

export class TaskMirrorLiveness {
  private supported = false;
  private sequence = 0;
  private nextProbeAt = Infinity;
  private activity = 0;
  private pending?: { readonly sequence: number; readonly deadline: number };
  private checking = false;
  private metadataLost = false;
  private transportLost = false;

  constructor(private readonly options: {
    readonly signal: AbortSignal;
    readonly active: () => boolean;
    readonly send: (message: string) => void;
    readonly check: (signal: AbortSignal) => Promise<TaskMirrorPlaybackStatus>;
    readonly fail: (recoverable: boolean) => void;
  }) {}

  enable(): void {
    if (this.supported) return;
    this.supported = true;
    this.progress();
  }

  progress(): void {
    if (!this.supported) return;
    this.activity++;
    this.pending = undefined;
    this.nextProbeAt = Date.now() + IDLE_DELAY_MS;
  }

  acknowledge(message: string): boolean {
    if (!this.pending || message !== `mirror:playback-ack:${this.pending.sequence}`) return false;
    this.progress();
    this.nextProbeAt = Date.now() + SUCCESS_DELAY_MS;
    return true;
  }

  metadataClosed(): void {
    if (this.options.signal.aborted || this.metadataLost) return;
    this.metadataLost = true;
    if (!this.checking) void this.verify();
  }

  transportFailed(): void {
    if (this.options.signal.aborted || this.metadataLost) return;
    if (this.checking) this.transportLost = true;
    else this.options.fail(true);
  }

  sample(idle: boolean, decoding: boolean): void {
    if (this.options.signal.aborted || !this.supported) return;
    if (!this.options.active() || decoding) return this.progress();
    if (!idle || this.checking) return;
    const now = Date.now();
    if (this.pending) {
      if (now >= this.pending.deadline) void this.verify();
      return;
    }
    if (now < this.nextProbeAt) return;
    const sequence = ++this.sequence;
    this.pending = { sequence, deadline: now + ACK_TIMEOUT_MS };
    try {
      this.options.send(`mirror:playback-probe:${sequence}`);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      void this.verify();
    }
  }

  private async verify(): Promise<void> {
    const { signal } = this.options;
    this.checking = true;
    const activity = this.activity;
    const controller = new AbortController();
    let stopWaiting: (() => void) | undefined;
    const status = await new Promise<TaskMirrorPlaybackStatus>((resolve) => {
      const abort = () => {
        controller.abort();
        resolve("unknown");
      };
      const timer = setTimeout(abort, STATUS_TIMEOUT_MS);
      stopWaiting = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
      };
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
      else void Promise.resolve()
        .then(() => controller.signal.aborted ? "unknown" : this.options.check(controller.signal))
        .then(resolve, () => resolve("unknown"));
    });
    stopWaiting?.();
    this.checking = false;
    if (signal.aborted) return;
    if (status === "terminal") return this.options.fail(false);
    if (this.metadataLost || this.transportLost || status === "transport_failed") return this.options.fail(true);
    if (!this.options.active()) return this.progress();
    if (activity === this.activity) this.options.fail(true);
  }
}
