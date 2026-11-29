import { z } from "zod";
import { waitForWorkspacePeerConnectivity, type WorkspacePeerConnectivity } from "./workspace-peer-connectivity";
import { workspaceContentRevisionSchema } from "./workspace-item";

export { WorkspaceReviewReadiness } from "./workspace-peer-connectivity";
export { WorkspaceReviewReadAttempt } from "./workspace-review-replay";

const encoder = new TextEncoder();
const directoryChangedSchema = z.strictObject({ directory_changed: z.literal(true) });

export function assertWorkspaceReviewDirectoryCurrent(result: unknown): void {
  if (directoryChangedSchema.safeParse(result).success) throw new Error("Directory changed. Refresh to continue.");
}
const sessionID = z.uuid().refine((id) => id === id.toLowerCase() && id !== "00000000-0000-0000-0000-000000000000");
const relayInstance = z.string().regex(/^[0-9a-f]{32}$/).optional();
const sdp = z.string().max(65536).refine((value) => value.trim().length > 0 && encoder.encode(value).length <= 65536);

const targetSchema = z.object({
  runtime_id: z.uuid(),
  task_id: z.uuid().optional(),
  project_resource_id: z.uuid().optional(),
  path: z.string().max(4096).refine((path) =>
    encoder.encode(path).length <= 4096 && !/\p{Cc}/u.test(path) && !path.split(/[/\\]/).some((part) => part === "." || part === ".."),
  ).optional(),
  scope: z.enum(["checkout", "directory", "run"]).optional(),
});

const offerRequestSchema = targetSchema.extend({ action: z.literal("offer"), sdp: z.strictObject({ type: z.literal("offer"), sdp }) }).strict();
const controlRequestSchema = targetSchema.extend({ action: z.enum(["refresh", "close"]), session_id: sessionID, relay_instance: relayInstance }).strict();

export const workspaceReviewPeerRequestSchema = z.discriminatedUnion("action", [offerRequestSchema, controlRequestSchema]).refine((target) =>
  !!target.task_id !== !!target.project_resource_id &&
    (target.scope !== "run" || !!target.task_id) && (target.scope !== "directory" || !!target.project_resource_id),
);

const lease = { session_id: sessionID, expires_at: z.iso.datetime({ offset: true }), relay_instance: relayInstance };
const directoryAuthority = z.strictObject({
  directory_id: workspaceContentRevisionSchema,
  file_operations_supported: z.boolean(),
});
export const workspaceReviewPeerLeaseSchema = z.strictObject(lease);
export const workspaceReviewPeerAnswerSchema = z.strictObject({
  ...lease,
  sdp: z.strictObject({ type: z.literal("answer"), sdp }),
  cancel_reads: z.boolean().optional(),
  parallel_reads: z.boolean().optional(),
  directory_positions: z.boolean().optional(),
  history_positions: z.boolean().optional(),
  directory_authority: directoryAuthority.optional().catch(undefined),
});

const workspaceReviewPeerEndpoint = "/api/local-reviews/workspace-peer";

export function workspaceReviewPeerHttpRequest(request: WorkspaceReviewPeerRequest) {
  if (request.action === "offer") {
    return { endpoint: `${workspaceReviewPeerEndpoint}?cancel_reads=1&parallel_reads=1&directory_positions=1&history_positions=1&directory_authority=1&claim_affinity=1`, body: request };
  }
  const { relay_instance, ...body } = request;
  return { endpoint: relay_instance ? `${workspaceReviewPeerEndpoint}?relay_instance=${encodeURIComponent(relay_instance)}` : workspaceReviewPeerEndpoint, body };
}
export const WORKSPACE_REVIEW_INITIAL_DIRECTORY_WAIT_MS = 3000;
export const WORKSPACE_REVIEW_INITIAL_GIT_WAIT_MS = 3000;
export const WORKSPACE_REVIEW_PEER_CAPACITY_BACKOFF_MS = 2_000;
const workspaceReviewCapacityError = z.object({ code: z.literal("workspace_review_peer_capacity_reached") });

export function isWorkspaceReviewPeerAtCapacity(status: number, body: unknown): boolean {
  return status === 429 && workspaceReviewCapacityError.safeParse(body).success;
}

export function workspaceReviewPeerAdmissionBackoff(status: number, body: unknown, retryAfterMs = 0): number {
  if (status !== 429 && status !== 503) return 0;
  const serverDelay = Number.isFinite(retryAfterMs) ? retryAfterMs : 0;
  const capacityDelay = isWorkspaceReviewPeerAtCapacity(status, body) ? WORKSPACE_REVIEW_PEER_CAPACITY_BACKOFF_MS : 0;
  return Math.max(serverDelay, capacityDelay);
}

export type WorkspaceReviewDirectoryAuthority = z.infer<typeof directoryAuthority>;

export const workspaceReviewHistoryOffsetSchema = z.int().positive().max(2_147_483_647);

export const workspaceReviewDirectoryPositionSchema = z.object({
  directory_offset: z.int().positive().max(2_147_483_647),
  listing_revision: workspaceContentRevisionSchema,
});

export type WorkspaceReviewPeerRequest = z.input<typeof workspaceReviewPeerRequestSchema>;
export type WorkspaceReviewPeerLease = z.infer<typeof workspaceReviewPeerLeaseSchema>;
export type WorkspaceReviewPeerAnswer = z.infer<typeof workspaceReviewPeerAnswerSchema>;

export type WorkspaceReviewPeerTarget = Readonly<Pick<z.input<typeof targetSchema>, "runtime_id" | "path" | "scope">> & (
  | { readonly task_id: string; readonly project_resource_id?: never }
  | { readonly project_resource_id: string; readonly task_id?: never }
);

export class WorkspaceReviewPeerContractError extends Error {
  readonly name = "WorkspaceReviewPeerContractError";

  constructor() {
    super("Invalid workspace review peer signal");
  }
}

const RENEW_RETRY_DELAY_MS = 1000;
const PEER_REUSE_GRACE_MS = 5_000;

type IdleWorkspacePeer = {
  readonly idleSince: number | undefined;
  close(backoff: false): void;
};

export function retireIdleWorkspacePeer(peers: Iterable<IdleWorkspacePeer>): boolean {
  let oldest: IdleWorkspacePeer | undefined;
  let oldestSince = Date.now() - PEER_REUSE_GRACE_MS;
  for (const peer of peers) {
    const since = peer.idleSince;
    if (since === undefined || since >= oldestSince) continue;
    oldest = peer;
    oldestSince = since;
  }
  oldest?.close(false);
  return !!oldest;
}

export async function renewWorkspaceReviewPeerLease<T>({
  deadline, signal, renew, httpStatus, retryAfterMs, isCurrent, connectivity,
}: {
  readonly deadline: number;
  readonly signal: AbortSignal;
  readonly renew: () => Promise<T>;
  readonly httpStatus: (error: unknown) => number | undefined;
  readonly retryAfterMs?: (error: unknown) => number | undefined;
  readonly isCurrent: () => boolean;
  readonly connectivity: WorkspacePeerConnectivity;
}): Promise<T> {
  const renewBeforeExpiry = async () => {
    await waitForWorkspacePeerConnectivity(connectivity, deadline, signal);
    if (signal.aborted || Date.now() >= deadline || !isCurrent()) {
      throw new DOMException("The workspace review lease expired", "AbortError");
    }
    const renewed = await renew();
    if (signal.aborted || Date.now() >= deadline || !isCurrent()) {
      throw new DOMException("The workspace review lease expired", "AbortError");
    }
    return renewed;
  };
  for (let retried = false; ; retried = true) {
    try {
      return await renewBeforeExpiry();
    } catch (error) {
      const status = httpStatus(error);
      const transient = status === undefined
        ? error instanceof TypeError || (error instanceof Error && error.name === "TimeoutError")
        : status === 0 || status === 408 || status === 429 || (status >= 500 && status <= 599 && status !== 501);
      const remaining = deadline - Date.now();
      if (!transient || signal.aborted || remaining <= 0 || !isCurrent()) throw error;
      const retryDelay = Math.max(RENEW_RETRY_DELAY_MS, retryAfterMs?.(error) ?? 0);
      const canRetry = !retried && retryDelay < remaining;
      // A transient signaling failure leaves the current authorization valid.
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", finish);
          resolve();
        };
        const timer = setTimeout(finish, canRetry ? retryDelay : remaining);
        signal.addEventListener("abort", finish, { once: true });
        if (signal.aborted) finish();
      });
      if (!canRetry || signal.aborted || Date.now() >= deadline || !isCurrent()) throw error;
    }
  }
}

const responseID = z.int().min(1).max(0xffffffff);
const responseFrameSchema = z.union([
  z.strictObject({ id: responseID, result: z.record(z.string(), z.unknown()) }),
  z.strictObject({ id: responseID, error: z.enum(["bad_request", "too_large", "failed"]) }),
]);
const BUSY_WAIT_MS = 250;
const MAX_WAITING_READS = 4;
const READ_REPLY_TIMEOUT_MS = 2500;
const CANCEL_REPLY_TIMEOUT_MS = 2500;

type PendingFrame = {
  readonly id: number;
  readonly text: string;
  readonly result: Promise<unknown>;
  readonly drained: Promise<unknown>;
  readonly finish: (result: unknown) => void;
  readers: number;
  canceled: boolean;
};

type ReadLane = { pending?: PendingFrame; waiting: number };

function withReadCancellation<T>(result: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return result;
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason ?? new DOMException("The workspace read was canceled", "AbortError"));
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    void result.then((value) => {
      signal.removeEventListener("abort", abort);
      if (signal.aborted) abort();
      else resolve(value);
    });
  });
}

export class WorkspaceReviewPeerReads {
  private sequence = 0;
  private readonly files: ReadLane = { waiting: 0 };
  private readonly git: ReadLane = { waiting: 0 };
  private disposed = false;
  private supportsCancellation = false;
  private parallelReads = false;

  constructor(
    private readonly send: (frame: string) => void,
    private readonly protocolFailed: () => void,
    private readonly transportFailed: () => void,
  ) {}

  get busy() { return !!(this.files.pending || this.git.pending); }
  enableReadCancellation() { this.supportsCancellation = true; }
  enableParallelReads() { this.parallelReads = true; }

  dispose() {
    this.disposed = true;
    this.files.pending?.finish(undefined);
    this.git.pending?.finish(undefined);
  }

  // An unavailable exchange returns undefined. A rejected wire request
  // returns null, which capability negotiation can recognize on older peers.
  async read(request: { readonly op: string }, signal?: AbortSignal): Promise<unknown> {
    const deadline = Date.now() + BUSY_WAIT_MS;
    const lane = this.parallelReads && request.op.startsWith("git.") ? this.git : this.files;
    for (;;) {
      if (signal?.aborted) throw signal.reason ?? new DOMException("The workspace read was canceled", "AbortError");
      if (this.disposed) return undefined;
      const pending = lane.pending;
      const id = pending?.id ?? this.sequence + 1;
      const text = JSON.stringify({ ...request, id });
      if (id > 0xffffffff || encoder.encode(text).length > 4096) return undefined;
      if (!pending) return this.subscribe(lane, this.start(lane, id, text), signal);
      if (pending.text === text && !pending.canceled) return this.subscribe(lane, pending, signal);
      if (!await this.waitForTurn(lane, pending, deadline, signal)) return undefined;
    }
  }

  private async subscribe(lane: ReadLane, pending: PendingFrame, signal?: AbortSignal) {
    pending.readers += 1;
    try {
      return await withReadCancellation(pending.result, signal);
    } finally {
      pending.readers -= 1;
      if (this.supportsCancellation && lane.pending === pending && !pending.canceled &&
          pending.readers === 0 && signal?.aborted) {
        this.cancelPending(pending);
      }
    }
  }

  private cancelPending(pending: PendingFrame) {
    if (pending.canceled) return;
    pending.canceled = true;
    try {
      this.send(JSON.stringify({ id: pending.id, op: "cancel" }));
    } catch {
      this.transportFailed();
    }
  }

  private async waitForTurn(lane: ReadLane, pending: PendingFrame, deadline: number, signal?: AbortSignal) {
    const remaining = deadline - Date.now();
    if (remaining <= 0 || lane.waiting >= MAX_WAITING_READS) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    lane.waiting += 1;
    try {
      const timeout = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), remaining); });
      const released = await withReadCancellation(Promise.race([pending.drained.then(() => true), timeout]), signal);
      return released && Date.now() < deadline;
    } finally {
      clearTimeout(timer);
      lane.waiting -= 1;
    }
  }

  receive(data: unknown) {
    if (!this.busy || typeof data !== "string" || data.length > 32768 || encoder.encode(data).length > 32768) {
      this.protocolFailed();
      return;
    }
    try {
      const raw: unknown = JSON.parse(data);
      const response = responseFrameSchema.safeParse(raw);
      if (!response.success) return this.protocolFailed();
      const { id } = response.data;
      const pending = this.files.pending?.id === id ? this.files.pending : this.git.pending;
      if (pending?.id !== id) return this.protocolFailed();
      pending.finish("result" in response.data ? response.data.result : null);
    } catch {
      this.protocolFailed();
    }
  }

  private start(lane: ReadLane, id: number, text: string): PendingFrame {
    this.sequence = id;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let finish!: PendingFrame["finish"];
    const drained = new Promise<unknown>((resolve) => {
      finish = (value) => {
        clearTimeout(timer);
        lane.pending = undefined;
        resolve(value);
      };
    });
    const timedOut = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => {
        if (!this.parallelReads || !this.supportsCancellation) {
          this.transportFailed();
          return;
        }
        // Let readers fall back now, but keep the lane reserved until
        // the runtime acknowledges cancellation or returns the raced reply.
        resolve(undefined);
        timer = setTimeout(this.transportFailed, CANCEL_REPLY_TIMEOUT_MS);
        this.cancelPending(pending);
      }, READ_REPLY_TIMEOUT_MS);
    });
    const pending = { id, text, result: Promise.race([drained, timedOut]), drained, finish, readers: 0, canceled: false };
    lane.pending = pending;
    try {
      this.send(text);
    } catch {
      this.transportFailed();
    }
    return pending;
  }
}
