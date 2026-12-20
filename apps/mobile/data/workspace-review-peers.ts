import {directoryTarget} from "@/data/project-directory";
import { z } from "zod";
import { onlineManager } from "@tanstack/react-query";
import { WORKSPACE_REVIEW_PEER_CAPABILITY } from "@multica/core/api/workspace-item";
import { WorkspacePeerGitGrants, WorkspacePeerGitReader } from "@multica/core/api/workspace-review-git";
import { gatherPeerIce } from "@multica/core/platform/peer-ice";
import { workspaceReviewPeerAdmissionBackoff, renewWorkspaceReviewPeerLease, retireIdleWorkspacePeer,
  WorkspaceReviewReadiness, type WorkspaceReviewDirectoryAuthority, type WorkspaceReviewPeerTarget } from "@multica/core/api/workspace-review-peer";
import type { RuntimeDevice } from "@multica/core/types";
import { api, ApiError } from "@/data/api";
import type { ProjectDirectorySource } from "@/data/project-directory";
import { currentSessionEpoch, sessionEpochChanged, subscribeSessionEpoch } from "@/data/session-epoch";
import { canUseNativePeerConnection, loadNativePeerConnection, type NativePeerConnection } from "./native-workspace-rtc";
import { assertWorkspaceReadActive, WorkspaceReviewChannel } from "./workspace-review-channel";

const WORKSPACE_REVIEW_OPEN_TIMEOUT = 45_000;
const MAX_LEASE_MS = 60_000;
const MAX_LIFETIME_MS = 300_000;
const RECENT_READ_MS = 45_000;
const REFRESH_LEAD_MS = 15_000;
const MIN_REFRESH_INTERVAL_MS = 15_000;
const FAILURE_BACKOFF_MS = 60_000;
const RECONNECT_BACKOFF_MS = 5_000;
const offerSchema = z.object({ type: z.literal("offer"), sdp: z.string() });
const runtimeIdSchema = z.uuid();
const peers = new Map<string, NativeReviewPeer>();
type PeerCooldown = { readonly until: number; readonly recoverable: boolean };
const cooldowns = new Map<string, PeerCooldown>();
const gitGrants = new WorkspacePeerGitGrants();
let appBackgrounded = false;

function runtimeKey({ workspaceId, runtimeId }: ProjectDirectorySource) {
  return JSON.stringify([workspaceId, runtimeId]);
}

export function setWorkspaceReviewAppBackgrounded(backgrounded: boolean) {
  appBackgrounded = backgrounded;
  if (backgrounded) {
    for (const peer of peers.values()) peer.close(false);
  }
}

function cooldown(key: string, delay: number, recoverable: boolean) {
  const until = Date.now() + delay;
  if ((cooldowns.get(key)?.until ?? 0) >= until) return;
  if (cooldowns.size >= 32) {
    const oldest = cooldowns.keys().next();
    if (!oldest.done) cooldowns.delete(oldest.value);
  }
  cooldowns.set(key, { until, recoverable });
}

export class NativeReviewPeer {
  readonly git: WorkspacePeerGitReader;
  readonly directoryCursors = new Map<string, string>();
  readonly historyCursors = new Map<string, { readonly cursor: string; readonly ref?: string }>();
  private readonly life = new AbortController();
  private readonly readiness = new WorkspaceReviewReadiness(WORKSPACE_REVIEW_OPEN_TIMEOUT);
  private readonly epoch = currentSessionEpoch();
  private readonly token = api.getToken();
  private readonly target: WorkspaceReviewPeerTarget;
  private readonly deadline = Date.now() + MAX_LIFETIME_MS;
  private connection?: NativePeerConnection;
  private channel?: WorkspaceReviewChannel;
  private session?: { session_id: string; relay_instance?: string };
  private expiry = 0;
  private lastRefresh = 0;
  private lastRead = -Infinity;
  private admitted = false;
  private servedRead = false;
  private directoryPositions = false;
  directoryAuthority?: WorkspaceReviewDirectoryAuthority;
  private historyPositions = false;
  private renewing = false;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly source: ProjectDirectorySource, private readonly key: string) {
    this.git = new WorkspacePeerGitReader({ cache: gitGrants, scope: key });
    this.target = {
      runtime_id: source.runtimeId, ...directoryTarget(source), path: source.rootPath, scope: "checkout",
    };
  }

  private get authorized() {
    return !sessionEpochChanged(this.epoch) && !!this.token && this.token === api.getToken();
  }

  get supportsDirectoryPositions() { return this.directoryPositions; }
  get supportsHistoryPositions() { return this.historyPositions; }
  get canReconnect() { return this.authorized; }
  get leaseExpired() { return this.session !== undefined && Date.now() >= this.expiry; }

  get ready() {
    return this.admitted && !this.life.signal.aborted && this.authorized && this.channel?.open === true && Date.now() < this.expiry;
  }

  get idleSince() {
    return this.ready && !this.channel?.busy && !this.renewing
      ? Math.max(this.lastRead, this.lastRefresh) : undefined;
  }

  async connect() {
    const signal = this.life.signal;
    const runtime = runtimeKey(this.source);
    this.timer = setTimeout(() => this.close(), WORKSPACE_REVIEW_OPEN_TIMEOUT);
    try {
      if (!this.authorized || signal.aborted) return this.close();
      if (!onlineManager.isOnline()) return this.close(false);
      const [Peer, ice] = await Promise.all([
        loadNativePeerConnection(),
        api.getWorkspacePeerICE(this.source, signal),
      ]);
      if (!Peer || !ice || !this.authorized || signal.aborted ||
        (ice.ice_transport_policy === "relay" && !ice.turn_configured)) return this.close();
      if (!onlineManager.isOnline()) return this.close(false);
      this.connection = new Peer({
        iceServers: ice.ice_servers,
        iceTransportPolicy: ice.ice_transport_policy,
      });
      this.channel = new WorkspaceReviewChannel(this.connection, {
        open: this.readiness.notify, close: () => this.close(), transportClosed: this.transportClosed,
      });
      this.connection.addEventListener("connectionstatechange", this.connectionChanged);
      const offer = offerSchema.safeParse(await this.connection.createOffer()).data;
      if (!offer || !this.authorized || signal.aborted) return this.close();
      await this.connection.setLocalDescription(offer);
      await gatherPeerIce(this.connection, signal);
      if (!onlineManager.isOnline()) return this.close(false);
      if ((cooldowns.get(runtime)?.until ?? 0) > Date.now()) return this.close(false);
      const sdp = this.connection.localDescription?.sdp;
      if (!sdp || !this.authorized || signal.aborted) return this.close();
      const answer = await api.signalWorkspaceReviewPeer(
        this.source.workspaceId, { ...this.target, action: "offer", sdp: { type: "offer", sdp } }, signal,
      );
      if (!answer || !("sdp" in answer) || !this.authorized || signal.aborted) return this.close();
      this.session = { session_id: answer.session_id, ...(answer.relay_instance && { relay_instance: answer.relay_instance }) };
      if (answer.cancel_reads) this.channel.enableReadCancellation();
      if (answer.parallel_reads) this.channel.enableParallelReads();
      this.directoryPositions = answer.directory_positions === true;
      this.directoryAuthority = answer.directory_authority;
      this.historyPositions = answer.history_positions === true;
      this.setExpiry(answer.expires_at);
      await this.connection.setRemoteDescription(answer.sdp);
      if (!this.authorized || signal.aborted) return this.close();
      this.admitted = true;
      this.readiness.notify();
    } catch (error) {
      const delay = error instanceof ApiError ? workspaceReviewPeerAdmissionBackoff(error.status, error.body, error.retryAfterMs) : 0;
      if (delay && this.authorized && !signal.aborted) {
        cooldown(runtime, delay, false);
        this.close(false);
        return;
      }
      this.close();
    }
  }

  async waitUntilReady(signal: AbortSignal, waitMs?: number, requireDirectoryAuthority = false) {
    await this.readiness.wait(() => this.ready || this.life.signal.aborted ||
      (requireDirectoryAuthority && this.admitted && !this.directoryAuthority), signal, waitMs);
    assertWorkspaceReadActive(signal);
    return this.ready && (!requireDirectoryAuthority || this.directoryAuthority) ? this : undefined;
  }

  async read(request: Parameters<WorkspaceReviewChannel["read"]>[0], signal?: AbortSignal) {
    assertWorkspaceReadActive(signal);
    if (!this.ready) return undefined;
    this.lastRead = Date.now();
    this.scheduleLease();
    const result = await this.channel?.read(request, signal);
    if (!this.authorized) throw new DOMException("The workspace review session changed", "AbortError");
    if (this.life.signal.aborted || Date.now() >= this.expiry) return undefined;
    if (result !== undefined && result !== null) this.servedRead = true;
    return result;
  }

  close(backoff: number | false = FAILURE_BACKOFF_MS, recoverable = false) {
    if (this.life.signal.aborted) return;
    peers.delete(this.key);
    if (backoff && this.authorized) cooldown(this.key, backoff, recoverable);
    clearTimeout(this.timer);
    this.life.abort();
    this.readiness.notify();
    try {
      this.channel?.dispose();
      this.connection?.removeEventListener("connectionstatechange", this.connectionChanged);
      this.connection?.close();
    } catch {
      // An incompatible native bridge must not prevent account teardown.
    }
    if (this.session && this.authorized && onlineManager.isOnline()) {
      void api.signalWorkspaceReviewPeer(
        this.source.workspaceId, { ...this.target, action: "close", ...this.session },
      ).catch(() => undefined);
    }
  }

  private readonly transportClosed = () => this.servedRead ? this.close(RECONNECT_BACKOFF_MS, true) : this.close();

  private readonly connectionChanged = () => {
    if (this.connection?.connectionState === "failed" || this.connection?.connectionState === "closed") this.transportClosed();
  };

  private setExpiry(raw: string) {
    this.lastRefresh = Date.now();
    this.expiry = Math.min(Date.parse(raw), this.deadline, this.lastRefresh + MAX_LEASE_MS);
    this.scheduleLease();
  }

  private scheduleLease() {
    if (this.renewing || this.life.signal.aborted) return;
    clearTimeout(this.timer);
    const refreshAt = Math.max(this.expiry - REFRESH_LEAD_MS, this.lastRefresh + MIN_REFRESH_INTERVAL_MS);
    const shouldRefresh = this.lastRead + RECENT_READ_MS >= refreshAt &&
      refreshAt < this.expiry && this.expiry < this.deadline;
    const next = shouldRefresh ? refreshAt : this.expiry;
    this.timer = setTimeout(() => {
      const now = Date.now();
      if (now >= this.expiry) this.close(false);
      else if (shouldRefresh && this.authorized && this.lastRead + RECENT_READ_MS >= now) void this.refresh();
      else this.timer = setTimeout(() => this.close(false), this.expiry - now);
    }, Math.max(0, next - Date.now()));
  }

  private async refresh() {
    const session = this.session;
    if (!session || !this.authorized) return this.close(false);
    this.renewing = true;
    this.timer = setTimeout(() => this.close(onlineManager.isOnline() ? FAILURE_BACKOFF_MS : false), Math.max(0, this.expiry - Date.now()));
    try {
      const lease = await renewWorkspaceReviewPeerLease({
        deadline: this.expiry,
        signal: this.life.signal,
        connectivity: onlineManager,
        isCurrent: () => this.authorized,
        httpStatus: (error) => error instanceof ApiError ? error.status : undefined,
        retryAfterMs: (error) => error instanceof ApiError ? error.retryAfterMs : undefined,
        renew: () => api.signalWorkspaceReviewPeer(
          this.source.workspaceId, { ...this.target, action: "refresh", ...session }, this.life.signal,
        ),
      });
      if (!lease || !this.authorized || this.life.signal.aborted) return this.close();
      this.setExpiry(lease.expires_at);
    } catch {
      this.close();
    } finally {
      this.renewing = false;
      this.scheduleLease();
    }
  }
}

subscribeSessionEpoch(() => {
  for (const peer of peers.values()) peer.close(false);
  cooldowns.clear();
  gitGrants.clear();
});

function findOrStartWorkspaceReviewPeer(
  source: ProjectDirectorySource,
  runtime: RuntimeDevice | undefined,
  demand = false,
) {
  if (appBackgrounded || !canUseNativePeerConnection() || !api.getToken() ||
    !runtimeIdSchema.safeParse(source.runtimeId).success ||
    !runtimeIdSchema.safeParse(source.taskId ?? source.resourceId).success ||
    !runtimeIdSchema.safeParse(source.workspaceId).success) return undefined;
  if (runtime) {
    const capabilities = runtime.metadata.capabilities;
    if (runtime.workspace_id !== source.workspaceId || runtime.id !== source.runtimeId ||
      runtime.owner_id !== source.userId || runtime.runtime_mode !== "local" || runtime.status !== "online" ||
      !Array.isArray(capabilities) || !capabilities.includes(WORKSPACE_REVIEW_PEER_CAPABILITY)) return undefined;
  }
  // After suspension the wall clock may have passed leases before their timers run.
  for (const peer of peers.values()) if (peer.leaseExpired) peer.close(false);
  const key = JSON.stringify([
    currentSessionEpoch(), source.userId, source.workspaceId, source.projectId,
    source.taskId ?? source.resourceId, source.runtimeId, source.rootPath,
  ]);
  const existing = peers.get(key);
  if (existing) return existing;
  if (!onlineManager.isOnline()) return undefined;
  const recent = cooldowns.get(key);
  const now = Date.now();
  const cooling = recent && recent.until > now && !(recent.recoverable && demand);
  if (cooling || (cooldowns.get(runtimeKey(source))?.until ?? 0) > now ||
      [...peers.values()].filter((peer) => !peer.ready).length >= 2) return undefined;
  if (peers.size >= 6 && !retireIdleWorkspacePeer(peers.values())) return undefined;
  cooldowns.delete(key);
  const peer = new NativeReviewPeer(source, key);
  peers.set(key, peer);
  void peer.connect();
  return peer;
}

export function workspaceReviewPeer(source: ProjectDirectorySource, runtime?: RuntimeDevice) {
  const peer = findOrStartWorkspaceReviewPeer(source, runtime);
  return peer?.ready ? peer : undefined;
}

export async function connectWorkspaceReviewPeer(source: ProjectDirectorySource, options: {
  readonly runtime: RuntimeDevice | undefined;
  readonly signal: AbortSignal;
  readonly waitMs?: number;
  readonly requireDirectoryAuthority?: boolean;
}) {
  const { runtime, signal, waitMs, requireDirectoryAuthority } = options;
  assertWorkspaceReadActive(signal);
  const epoch = currentSessionEpoch();
  const peer = await findOrStartWorkspaceReviewPeer(source, runtime, true)?.waitUntilReady(signal, waitMs, requireDirectoryAuthority);
  assertWorkspaceReadActive(signal);
  if (sessionEpochChanged(epoch)) throw new DOMException("The workspace review session changed", "AbortError");
  return peer;
}
