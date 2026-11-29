import { ApiError, getApi, type ApiClient } from "@multica/core/api";
import { workspaceReviewPeerAdmissionBackoff, renewWorkspaceReviewPeerLease, retireIdleWorkspacePeer, WORKSPACE_REVIEW_INITIAL_DIRECTORY_WAIT_MS,
  WorkspaceReviewReadiness, type WorkspaceReviewDirectoryAuthority, type WorkspaceReviewPeerTarget } from "@multica/core/api/workspace-review-peer";
import { WorkspacePeerGitGrants, WorkspacePeerGitReader } from "@multica/core/api/workspace-review-git";
import { useAuthStore } from "@multica/core/auth";
import { gatherPeerIce } from "@multica/core/platform/peer-ice";
import { onlineManager } from "@tanstack/react-query";
import { peerConfiguration } from "../runtimes/components/mirror/mirror-peer";
import { WorkspaceReviewPeerChannel } from "./workspace-review-peer-channel";

const MAX_PEERS = 6;
const MAX_NEGOTIATING_PEERS = 2;
const MAX_COOLDOWNS = 32;
const RECENT_READ_MS = 45_000;
const MAX_LEASE_MS = 60_000;
const MAX_LIFETIME_MS = 300_000;
const REFRESH_LEAD_MS = 15_000;
const MIN_REFRESH_INTERVAL_MS = 15_000;
const FAILURE_BACKOFF_MS = 60_000;
const RECONNECT_BACKOFF_MS = 5_000;
const OPEN_TIMEOUT_MS = 50_000;

export type WorkspaceReviewPeerScope = {
  readonly workspaceId: string;
  readonly target: WorkspaceReviewPeerTarget;
};

type Owner = {
  readonly client: ApiClient;
  readonly account: string;
  readonly binding: ReturnType<ApiClient["bindWorkspaceReviewPeerSession"]>;
  readonly dispose: () => void;
};

let owner: Owner | undefined;
const peers = new Map<string, WorkspaceReviewPeer>();
type PeerCooldown = { readonly until: number; readonly recoverable: boolean };
const cooldowns = new Map<string, PeerCooldown>();
const gitGrants = new WorkspacePeerGitGrants();

function ownerIsCurrent(binding: Owner): boolean {
  const auth = useAuthStore.getState?.();
  return auth?.status === "authenticated" && auth.user?.id === binding.account &&
    binding.client === getApi() && binding.binding.isCurrent();
}

function currentOwner(): Owner | undefined {
  if (owner && !ownerIsCurrent(owner)) owner.dispose();
  if (owner) return owner;
  const auth = useAuthStore.getState?.();
  if (auth?.status !== "authenticated" || !auth.user?.id) return undefined;
  const client = getApi();
  const binding = client.bindWorkspaceReviewPeerSession();
  const dispose = () => {
    owner = undefined;
    unsubscribe();
    binding.signal.removeEventListener("abort", dispose);
    for (const peer of peers.values()) peer.close(false);
    cooldowns.clear();
    gitGrants.clear();
  };
  const unsubscribe = useAuthStore.subscribe(() => {
    if (owner && !ownerIsCurrent(owner)) owner.dispose();
  });
  owner = { client, account: auth.user.id, binding, dispose };
  binding.signal.addEventListener("abort", dispose, { once: true });
  return owner;
}

function setPeerCooldown(key: string, delay = FAILURE_BACKOFF_MS, recoverable = false) {
  const until = Date.now() + delay;
  if ((cooldowns.get(key)?.until ?? 0) >= until) return;
  if (cooldowns.size >= MAX_COOLDOWNS) {
    const oldest = cooldowns.keys().next();
    if (!oldest.done) cooldowns.delete(oldest.value);
  }
  cooldowns.set(key, { until, recoverable });
}

function runtimeKey({ workspaceId, target }: WorkspaceReviewPeerScope) {
  return JSON.stringify([workspaceId, target.runtime_id]);
}

// Cursors bind to a single connection and selector. Keep only recent positions.
export function rememberWorkspaceReviewCursor<K, V>(cursors: Map<K, V>, key: K, value: V) {
  if (cursors.size >= 32) {
    const oldest = cursors.keys().next();
    if (!oldest.done) cursors.delete(oldest.value);
  }
  cursors.set(key, value);
}

class WorkspaceReviewPeer {
  readonly git: WorkspacePeerGitReader;
  readonly historyCursors = new Map<string, { readonly cursor: string; readonly ref?: string }>();
  readonly directoryCursors = new Map<string, { readonly path: string; readonly offset: number }>();
  private readonly life = new AbortController();
  private readonly readiness = new WorkspaceReviewReadiness(OPEN_TIMEOUT_MS);
  // The runtime's lifetime starts after the client's, so this is conservative.
  private readonly deadline = Date.now() + MAX_LIFETIME_MS;
  private rtc?: RTCPeerConnection;
  private session?: { session_id: string; relay_instance?: string };
  private channel?: WorkspaceReviewPeerChannel;
  private timer?: ReturnType<typeof setTimeout>;
  private expires = 0;
  private lastRefresh = 0;
  private lastRead = 0;
  private authenticatedAnswer = false;
  private servedRead = false;
  private directoryPositions = false;
  directoryAuthority?: WorkspaceReviewDirectoryAuthority;
  private historyPositions = false;
  private refreshing = false;

  constructor(private readonly owner: Owner, private readonly scope: WorkspaceReviewPeerScope, private readonly key: string) {
    this.git = new WorkspacePeerGitReader({ cache: gitGrants, scope: key });
  }

  get supportsDirectoryPositions() { return this.directoryPositions; }
  get supportsHistoryPositions() { return this.historyPositions; }
  get canReconnect() { return ownerIsCurrent(this.owner); }
  get leaseExpired() { return this.session !== undefined && Date.now() >= this.expires; }

  get ready() {
    return this.authenticatedAnswer && !this.life.signal.aborted && this.channel?.ready === true && Date.now() < this.expires && ownerIsCurrent(this.owner);
  }

  get idleSince() {
    return this.ready && !this.channel?.busy && !this.refreshing
      ? Math.max(this.lastRead, this.lastRefresh) : undefined;
  }

  async connect() {
    const { target, workspaceId } = this.scope;
    const runtime = runtimeKey(this.scope);
    const signal = this.life.signal;
    this.timer = setTimeout(() => this.close(), OPEN_TIMEOUT_MS);
    try {
      const config = await this.owner.client.getMirrorICEConfig(target.runtime_id, { workspaceId, signal });
      if (!this.checkOwner()) return;
      const peer = new RTCPeerConnection(peerConfiguration(config));
      this.rtc = peer;
      this.channel = new WorkspaceReviewPeerChannel(peer, {
        open: this.readiness.notify, close: () => this.close(), transportClosed: this.transportClosed,
      });
      peer.addEventListener("connectionstatechange", this.connectionChanged);
      const offer = await peer.createOffer();
      signal.throwIfAborted();
      await peer.setLocalDescription(offer);
      signal.throwIfAborted();
      await gatherPeerIce(peer, signal);
      if (!this.checkOwner()) return;
      if (!onlineManager.isOnline()) return this.close(0);
      if ((cooldowns.get(runtime)?.until ?? 0) > Date.now()) return this.close(false);
      const sdp = peer.localDescription?.sdp;
      if (!sdp) return this.close();
      const answer = await this.owner.client.signalWorkspaceReviewPeer(workspaceId, { ...target, action: "offer", sdp: { type: "offer", sdp } }, signal);
      if (!this.checkOwner()) return;
      this.session = { session_id: answer.session_id, ...(answer.relay_instance && { relay_instance: answer.relay_instance }) };
      if (answer.cancel_reads) this.channel.enableReadCancellation();
      if (answer.parallel_reads) this.channel.enableParallelReads();
      this.directoryPositions = answer.directory_positions === true;
      this.directoryAuthority = answer.directory_authority;
      this.historyPositions = answer.history_positions === true;
      this.setExpiry(answer.expires_at);
      await peer.setRemoteDescription(answer.sdp);
      if (this.checkOwner()) {
        this.authenticatedAnswer = true;
        this.readiness.notify();
      }
    } catch (error) {
      const delay = error instanceof ApiError ? workspaceReviewPeerAdmissionBackoff(error.status, error.body, error.retryAfterMs) : 0;
      if (delay && this.checkOwner()) {
        setPeerCooldown(runtime, delay);
        this.close(false);
        return;
      }
      if (error instanceof ApiError && error.status === 501 && this.checkOwner()) setPeerCooldown(runtimeKey(this.scope));
      this.close();
    }
  }

  async waitUntilReady(signal?: AbortSignal, waitMs?: number, requireDirectoryAuthority = false) {
    await this.readiness.wait(() => this.ready || this.life.signal.aborted ||
      (requireDirectoryAuthority && this.authenticatedAnswer && !this.directoryAuthority), signal, waitMs);
    signal?.throwIfAborted();
    if (!ownerIsCurrent(this.owner)) throw new DOMException("The workspace review peer belongs to a previous session", "AbortError");
    return this.ready && (!requireDirectoryAuthority || this.directoryAuthority) ? this : undefined;
  }

  async read(request: Parameters<WorkspaceReviewPeerChannel["read"]>[0], signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (!this.ready) return undefined;
    this.lastRead = Date.now();
    this.schedule();
    const response = await this.channel?.read(request, signal);
    if (!ownerIsCurrent(this.owner)) {
      if (owner === this.owner) this.owner.dispose();
      throw new DOMException("The workspace review peer belongs to a previous session", "AbortError");
    }
    if (this.life.signal.aborted || Date.now() >= this.expires) return undefined;
    if (response !== undefined && response !== null) this.servedRead = true;
    return response;
  }

  close(backoff: number | false = FAILURE_BACKOFF_MS, recoverable = false) {
    if (this.life.signal.aborted) return;
    peers.delete(this.key);
    if (backoff !== false) setPeerCooldown(this.key, backoff, recoverable);
    clearTimeout(this.timer);
    this.life.abort();
    this.readiness.notify();
    this.channel?.dispose();
    this.rtc?.removeEventListener("connectionstatechange", this.connectionChanged);
    this.rtc?.close();
    this.historyCursors.clear();
    this.directoryCursors.clear();
    if (this.session && ownerIsCurrent(this.owner) && onlineManager.isOnline()) {
      const { target, workspaceId } = this.scope;
      // SCTP closure also releases the runtime peer if HTTPS cleanup fails.
      void this.owner.client.signalWorkspaceReviewPeer(workspaceId, { ...target, action: "close", ...this.session }, this.owner.binding.signal).catch(() => undefined);
    }
  }

  private checkOwner() {
    if (this.life.signal.aborted) return false;
    if (ownerIsCurrent(this.owner)) return true;
    this.owner.dispose();
    return false;
  }

  private readonly transportClosed = () => this.servedRead ? this.close(RECONNECT_BACKOFF_MS, true) : this.close();

  private readonly connectionChanged = () => {
    if (this.rtc?.connectionState === "failed" || this.rtc?.connectionState === "closed") this.transportClosed();
  };

  private setExpiry(expiresAt: string) {
    this.lastRefresh = Date.now();
    this.expires = Math.min(Date.parse(expiresAt), this.deadline, this.lastRefresh + MAX_LEASE_MS);
    this.schedule();
  }

  private schedule() {
    if (this.refreshing) return;
    clearTimeout(this.timer);
    const refreshAt = Math.max(this.expires - REFRESH_LEAD_MS, this.lastRefresh + MIN_REFRESH_INTERVAL_MS);
    const recent = this.channel?.busy || this.lastRead + RECENT_READ_MS >= refreshAt;
    const next = recent && refreshAt < this.expires && this.expires < this.deadline ? refreshAt : this.expires;
    this.timer = setTimeout(() => void this.maintain(), Math.max(0, next - Date.now()));
  }

  private async maintain() {
    if (!this.checkOwner()) return;
    if (Date.now() >= this.expires) return this.close(0);
    if (!this.channel?.busy && this.lastRead + RECENT_READ_MS < Date.now()) {
      this.timer = setTimeout(() => this.close(0), this.expires - Date.now());
      return;
    }
    const session = this.session;
    if (!session) return this.close();
    const { target, workspaceId } = this.scope;
    this.refreshing = true;
    this.timer = setTimeout(() => this.close(onlineManager.isOnline() ? FAILURE_BACKOFF_MS : 0), this.expires - Date.now());
    try {
      const result = await renewWorkspaceReviewPeerLease({
        deadline: this.expires,
        signal: this.life.signal,
        connectivity: onlineManager,
        isCurrent: () => this.checkOwner(),
        httpStatus: (error) => error instanceof ApiError ? error.status : undefined,
        retryAfterMs: (error) => error instanceof ApiError ? error.retryAfterMs : undefined,
        renew: () => this.owner.client.signalWorkspaceReviewPeer(
          workspaceId, { ...target, action: "refresh", ...session }, this.life.signal,
        ),
      });
      this.refreshing = false;
      if (this.checkOwner()) this.setExpiry(result.expires_at);
    } catch {
      this.close();
    }
  }
}

function reviewScopeKey({ target, workspaceId }: WorkspaceReviewPeerScope) {
  return JSON.stringify([workspaceId, target.runtime_id, target.task_id, target.project_resource_id, target.path, target.scope]);
}

export function reuseWorkspaceReviewPeer(scope: WorkspaceReviewPeerScope): WorkspaceReviewPeer | undefined {
  const key = reviewScopeKey(scope);
  const peer = peers.get(key);
  if (peer && !peer.leaseExpired) return peer.ready ? peer : undefined;
  // A preview can replace a retired peer, without preflighting a cold scope.
  if (owner && ownerIsCurrent(owner) && (peer || cooldowns.has(key))) return warmWorkspaceReviewPeer(scope);
  return undefined;
}

function findOrStartWorkspaceReviewPeer(scope: WorkspaceReviewPeerScope, demand = false): WorkspaceReviewPeer | undefined {
  if (typeof RTCPeerConnection === "undefined") return undefined;
  const current = currentOwner();
  if (!current) return undefined;
  // After suspension the wall clock may have passed leases before their timers run.
  for (const peer of peers.values()) if (peer.leaseExpired) peer.close(false);
  const key = reviewScopeKey(scope);
  const existing = peers.get(key);
  if (existing) return existing;
  if (!onlineManager.isOnline()) return undefined;
  const now = Date.now();
  const recent = cooldowns.get(key);
  const cooling = recent && recent.until > now && !(recent.recoverable && demand);
  if (cooling || (cooldowns.get(runtimeKey(scope))?.until ?? 0) > now ||
      [...peers.values()].filter((peer) => !peer.ready).length >= MAX_NEGOTIATING_PEERS) return undefined;
  if (peers.size >= MAX_PEERS && !retireIdleWorkspacePeer(peers.values())) return undefined;
  cooldowns.delete(key);
  const peer = new WorkspaceReviewPeer(current, scope, key);
  peers.set(key, peer);
  void peer.connect();
  return peer;
}

export function warmWorkspaceReviewPeer(scope: WorkspaceReviewPeerScope): WorkspaceReviewPeer | undefined {
  const peer = findOrStartWorkspaceReviewPeer(scope);
  return peer?.ready ? peer : undefined;
}

export async function connectWorkspaceReviewPeer(scope: WorkspaceReviewPeerScope, signal?: AbortSignal, waitMs?: number) {
  signal?.throwIfAborted();
  return findOrStartWorkspaceReviewPeer(scope, true)?.waitUntilReady(signal, waitMs);
}

export async function connectWorkspaceReviewDirectory(scope: WorkspaceReviewPeerScope, signal: AbortSignal) {
  signal.throwIfAborted();
  const peer = await findOrStartWorkspaceReviewPeer(scope, true)?.waitUntilReady(signal, WORKSPACE_REVIEW_INITIAL_DIRECTORY_WAIT_MS, true);
  return peer?.directoryAuthority;
}
