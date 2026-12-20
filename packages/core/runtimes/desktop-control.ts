import type { AgentDesktopControlStatus, MirrorSource } from "../types/vscreen";
import type { AgentDesktopControlInput } from "../types/vscreen";
import type { DesktopInput } from "./desktop-gestures";

export type ControlStopTarget = { controlId: string } | { requestId: string };

interface Transport {
  request(): Promise<AgentDesktopControlStatus | null>;
  status(signal: AbortSignal): Promise<AgentDesktopControlStatus | null>;
  send(controlId: string, input: AgentDesktopControlInput, signal: AbortSignal): Promise<Result>;
  stop(target: ControlStopTarget): Promise<void>;
}
type Result = { clipboard: string | null; textTarget?: boolean } | null;
type Job = { input: DesktopInput; finish: (result: Result) => void };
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
  private sending = false;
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
    this.controlId = undefined;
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
      if (input.action === "move" && last?.input.action === "move") {
        last.finish(null);
        this.jobs.pop();
      } else if (input.action === "scroll" && last?.input.action === "scroll") {
        const delta = (a = 0, b = 0) => Math.max(-200, Math.min(200, a + b));
        last.input = { ...input, dx: delta(last.input.dx, input.dx), dy: delta(last.input.dy, input.dy) };
        finish(null);
        return;
      }
      if (this.jobs.length >= 16) {
        finish(null);
        void this.stop("unknown");
        return;
      }
      this.jobs.push({ input, finish });
      void this.drain();
    });
  }

  private async drain() {
    if (this.sending) return;
    this.sending = true;
    while (this.controlId && this.jobs.length) {
      if (Date.now() >= (this.current.deadline ?? 0)) {
        void this.stop("ended");
        break;
      }
      const job = this.jobs.shift()!;
      const { signal } = this.signal;
      const result = await this.api
        .send(this.controlId, { ...job.input, source: this.source }, signal)
        .catch(() => null);
      job.finish(signal.aborted ? null : result);
      if (!signal.aborted && !result) void this.stop("unknown");
    }
    this.sending = false;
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
