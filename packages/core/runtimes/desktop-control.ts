import type { AgentDesktopControlInput, AgentDesktopControlStatus, DesktopInputOrder, MirrorSource } from "../types/vscreen";
import type { DesktopInput } from "./desktop-gestures";

export type ControlStopTarget = { controlId: string } | { requestId: string };

interface Transport {
  request(): Promise<AgentDesktopControlStatus | null>;
  status(signal: AbortSignal): Promise<AgentDesktopControlStatus | null>;
  newStream?(): string | undefined;
  send(controlId: string, input: AgentDesktopControlInput, signal: AbortSignal, order?: DesktopInputOrder): Promise<Result>;
  stop(target: ControlStopTarget): Promise<void>;
}
type Result = { clipboard: string | null; textTarget?: boolean } | null;
type Job = {
  input: DesktopInput;
  finish: (result: Result) => void;
  timeout?: ReturnType<typeof setTimeout>;
  final?: boolean;
};
type Motion = {
  stream: string;
  sequence: number;
  nextAt: number;
  roundTrip?: number;
  scroll: boolean;
  batch?: { first: number; input: DesktopInput; travelX: number; travelY: number };
};
const samePoint = (a: DesktopInput, b: DesktopInput) => a.x === b.x && a.y === b.y;
const maxWheelLines = 200;
const motionTimeout = 4000;
const maxInFlight = 3;
const sampleSpacing = 32;
export type ControlView = {
  state:
    | "view"
    | "requesting"
    | "waiting"
    | "busy"
    | "approval_pending"
    | "other_controller"
    | "active"
    | "stopping"
    | "unknown"
    | "stop_failed"
    | "ended";
  deadline?: number;
};

export class DesktopControl {
  private current: ControlView = { state: "view" };
  private controlId?: string;
  private stopTarget?: ControlStopTarget;
  private signal = new AbortController();
  private poll?: ReturnType<typeof setTimeout>;
  private expiry?: ReturnType<typeof setTimeout>;
  private jobs: Job[] = [];
  private inFlight = new Set<Job>();
  private motion?: Motion;
  private wake?: ReturnType<typeof setTimeout>;
  private disposed = false;
  private requesting?: Promise<AgentDesktopControlStatus | null>;

  constructor(
    private readonly api: Transport,
    private readonly source: MirrorSource,
    private readonly update: (view: ControlView) => void,
  ) {}

  private show(view: ControlView) {
    this.current = view;
    if (!this.disposed) this.update(view);
  }

  async request() {
    if (
      this.disposed ||
      !["view", "busy", "approval_pending", "other_controller", "ended", "unknown"].includes(this.current.state)
    )
      return;
    this.stopTarget = undefined;
    this.signal = new AbortController();
    const { signal } = this.signal;
    this.show({ state: "requesting" });
    this.requesting = this.api.request().catch(() => null);
    const result = await this.requesting;
    this.requesting = undefined;
    if (!signal.aborted) this.accept(result);
  }

  private accept(status: AgentDesktopControlStatus | null) {
    if (!status) return void this.stop("unknown");
    if (status.state === "controlling") {
      const deadline = Math.min(
        Date.parse(status.leaseExpiresAt ?? ""),
        Date.parse(status.leaseMaxExpiresAt ?? ""),
      );
      if (
        !status.controlId ||
        !Number.isFinite(deadline) ||
        deadline <= Date.now() ||
        (this.controlId && this.controlId !== status.controlId)
      )
        return void this.stop("ended");
      if (!this.controlId && status.orderedMoves) {
        const stream = this.api.newStream?.();
        if (stream) this.motion = { stream, sequence: 0, nextAt: 0, scroll: !!status.orderedScroll };
      }
      this.controlId = status.controlId;
      this.stopTarget = { controlId: status.controlId };
      this.show({ state: "active", deadline });
      clearTimeout(this.expiry);
      this.expiry = setTimeout(() => void this.stop("ended"), deadline - Date.now());
    } else if (status.state === "waiting_for_approval" && !this.controlId && status.requestId) {
      this.stopTarget = { requestId: status.requestId };
      this.show({ state: "waiting" });
    } else {
      this.reset();
      this.show({
        state: status.state === "approval_pending" || status.state === "other_controller" ? status.state : "ended",
      });
      return;
    }
    const { signal } = this.signal;
    this.poll = setTimeout(async () => {
      const next = await this.api.status(signal).catch(() => null);
      if (!signal.aborted) this.accept(next);
    }, 2000);
  }

  private reset() {
    this.signal.abort();
    clearTimeout(this.poll);
    clearTimeout(this.expiry);
    clearTimeout(this.wake);
    this.wake = undefined;
    this.motion = undefined;
    this.controlId = undefined;
    for (const job of this.inFlight) {
      clearTimeout(job.timeout);
      job.finish(null);
    }
    this.inFlight.clear();
    for (const job of this.jobs.splice(0)) job.finish(null);
  }

  async stop(after: ControlView["state"] = "view") {
    if (!["requesting", "active", "waiting", "stop_failed"].includes(this.current.state))
      return this.current.state !== "stopping";
    this.reset();
    this.show({ state: "stopping" });
    if (this.requesting) {
      const late = await this.requesting;
      if (late?.state === "controlling" && late.controlId) this.stopTarget = { controlId: late.controlId };
      if (late?.state === "waiting_for_approval" && late.requestId) this.stopTarget = { requestId: late.requestId };
    }
    try {
      if (this.stopTarget) await this.api.stop(this.stopTarget);
      this.stopTarget = undefined;
      this.show({ state: after });
      return true;
    } catch {
      this.show({ state: "stop_failed" });
      return false;
    }
  }

  dispose() {
    this.disposed = true;
    void this.stop();
  }

  send(input: DesktopInput): Promise<Result> {
    if (this.disposed || !this.controlId || this.current.state !== "active") return Promise.resolve(null);
    if (input.action === "scroll" && !input.dx && !input.dy) return Promise.resolve(null);
    return new Promise((finish) => {
      const last = this.jobs.at(-1);
      if (
        input.action === "text" &&
        last?.input.action === "text" &&
        last.input.text &&
        input.text &&
        last.input.text.length + input.text.length <= 16000
      ) {
        last.input = { action: "text", text: last.input.text + input.text };
        const previous = last.finish;
        last.finish = (result) => {
          previous(result);
          finish(result);
        };
        return;
      }
      const positionedClick = this.motion && (input.action === "click" || input.action === "right_click" || input.action === "double_click");
      if (last?.input.action === "move" && (input.action === "move" || (positionedClick && samePoint(last.input, input)))) {
        last.finish(null);
        this.jobs.pop();
      } else if (input.action === "scroll" && last?.input.action === "scroll" && samePoint(last.input, input)) {
        const dx = (last.input.dx ?? 0) + (input.dx ?? 0);
        const dy = (last.input.dy ?? 0) + (input.dy ?? 0);
        // Never clamp away an unsent delta. A full job starts another batch.
        if (Math.max(Math.abs(dx), Math.abs(dy)) <= maxWheelLines) {
          last.finish(null);
          if (!dx && !dy) {
            this.jobs.pop();
            finish(null);
          } else {
            last.input = { ...input, dx, dy };
            last.finish = finish;
          }
          return;
        }
      }
      if (this.jobs.length >= 16) {
        finish(null);
        void this.stop("unknown");
        return;
      }
      this.jobs.push({ input, finish });
      this.drain();
    });
  }

  // Reserve one extra slot for the final position on lift. It can supersede
  // older samples still on the wire, but cannot leapfrog a discrete action.
  flushMotion() {
    const last = this.jobs.at(-1);
    if (!last || (last.input.action !== "move" && last.input.action !== "scroll")) return;
    last.final = true;
    this.drain();
  }

  canCoast() {
    return this.current.state === "active" && (this.motion?.roundTrip ?? Infinity) < 110 &&
      !this.jobs.length && this.inFlight.size < 2 &&
      (!this.inFlight.size || this.inFlight.values().next().value?.input.action === "scroll");
  }

  private drain() {
    const job = this.jobs[0];
    if (!job || !this.controlId || this.inFlight.size >= maxInFlight + (job.final ? 1 : 0)) return;
    if (Date.now() >= (this.current.deadline ?? 0)) return void this.stop("ended");
    const { input } = job;
    const scrolling = input.action === "scroll";
    const motion = input.action === "move" || (scrolling && this.motion?.scroll) ? this.motion : undefined;
    const batch = this.inFlight.size && scrolling ? motion?.batch : undefined;
    const travelX = (batch?.travelX ?? 0) + Math.abs(input.dx ?? 0);
    const travelY = (batch?.travelY ?? 0) + Math.abs(input.dy ?? 0);
    // Only overlap samples of the same kind. Every other action is a barrier,
    // including a click, a drag, a change of scroll target or a text commit.
    if (this.inFlight.size) {
      if (!motion || this.inFlight.values().next().value?.input.action !== input.action) return;
      if (scrolling && (!batch || !samePoint(batch.input, input) || Math.max(travelX, travelY) > maxWheelLines)) return;
      const wait = motion.nextAt - performance.now();
      if (!job.final && wait > 0) {
        this.wake ??= setTimeout(() => {
          this.wake = undefined;
          this.drain();
        }, Math.ceil(wait));
        return;
      }
    }
    clearTimeout(this.wake);
    this.wake = undefined;
    this.jobs.shift();
    this.inFlight.add(job);
    let sample = input;
    let order: DesktopInputOrder | undefined;
    if (motion) {
      const sequence = ++motion.sequence;
      const pacing = Math.min(120, (motion.roundTrip ?? 0) / maxInFlight);
      motion.nextAt = performance.now() + Math.max(sampleSpacing, pacing);
      order = { stream: motion.stream, sequence };
      if (scrolling) {
        const first = batch?.first ?? sequence;
        sample = { ...input, dx: (batch?.input.dx ?? 0) + (input.dx ?? 0), dy: (batch?.input.dy ?? 0) + (input.dy ?? 0) };
        motion.batch = { first, input: sample, travelX, travelY };
        order = { ...order, scrollBatch: first };
      }
    }
    if (scrolling || input.action === "move") {
      job.timeout = setTimeout(() => void this.stop("unknown"), motionTimeout);
    }
    void this.dispatch(job, this.controlId, { ...sample, source: this.source }, order);
  }

  private async dispatch(job: Job, id: string, input: AgentDesktopControlInput, order?: DesktopInputOrder) {
    const { signal } = this.signal;
    const started = performance.now();
    let result: Result;
    try {
      result = order ? await this.api.send(id, input, signal, order) : await this.api.send(id, input, signal);
    } catch {
      result = null;
    }
    if (signal.aborted) return;
    if (order && this.motion) {
      const elapsed = performance.now() - started;
      this.motion.roundTrip = (this.motion.roundTrip ?? elapsed) * 0.75 + elapsed * 0.25;
    }
    clearTimeout(job.timeout);
    this.inFlight.delete(job);
    job.finish(result);
    if (!result) return void this.stop("unknown");
    this.drain();
  }
}

export type ManagementTarget =
  | { kind: "approval"; id: string; member: string; expires: number }
  | { kind: "lease"; id: string; member: string; expires: number };

export function desktopManagementTarget(
  status: AgentDesktopControlStatus | null | undefined,
  now = Date.now(),
): ManagementTarget | null {
  if (!status?.canManage) return null;
  if (status.state === "approval_pending" && status.requestId && status.requesterId) {
    const expires = Date.parse(status.requestExpiresAt ?? "");
    return expires > now ? { kind: "approval", id: status.requestId, member: status.requesterId, expires } : null;
  }
  if (status.state === "other_controller" && status.controlId && status.controllerId) {
    const expires = Math.min(Date.parse(status.leaseExpiresAt ?? ""), Date.parse(status.leaseMaxExpiresAt ?? ""));
    return expires > now ? { kind: "lease", id: status.controlId, member: status.controllerId, expires } : null;
  }
  return null;
}
