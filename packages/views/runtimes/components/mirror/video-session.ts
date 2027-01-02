import { prepareVscreenReceiveOffer } from "@multica/core/runtimes/vscreen-receive-offer";
import { onlineManager } from "@tanstack/react-query";
import {
  ApiError,
  parseVscreenVideoMetadata,
  VscreenScopeError,
  vscreenErrorReason,
  type VscreenApi,
} from "@multica/core/api";
import type {
  MirrorSourceBinding,
  MirrorVideoProfile,
  VscreenViewerSession,
} from "@multica/core/types";
import { firstMirrorIceServers, peerIceServers } from "./mirror-peer";
import { waitForMirrorAnswer } from "./video-answer";
import { gatherPeerIce, tlsRelayIceServers } from "@multica/core/platform/peer-ice";
import { MirrorIceConfigUnavailable, readMirrorIceConfig, sendMirrorOfferWhenOnline } from "@multica/core/runtimes/mirror-signaling";
import { MIRROR_DISCONNECT_FRAME_GRACE_MS } from "@multica/core/runtimes/mirror-video-stats";
import { observeMirrorVideoStats } from "./video-stats";
import {
  MirrorVideoError,
  type MirrorVideoCallbacks,
} from "./video-session-types";

export { MirrorVideoError } from "./video-session-types";
export type {
  MirrorVideoState,
  MirrorVideoCallbacks,
} from "./video-session-types";

const FIRST_FRAME_TIMEOUT_MS = 15_000;
// Give natural media a brief start, then make only three bounded recovery attempts.
const FIRST_FRAME_KEYFRAME_DELAYS_MS = [250, 2_000, 5_000] as const;
const GRANT_RENEW_INTERVAL_MS = 10_000;
const RECENT_SOURCE_FRAME_MS = 2_500;
const PRESENTATION_GAP_MS = 2_500;
const METADATA_CLOSE_CHECK_MS = 3_000;
const PLAYBACK_IDLE_PROBE_MS = 6_000;
const PLAYBACK_PROBE_INTERVAL_MS = 20_000;
const PLAYBACK_PROBE_TIMEOUT_MS = 4_000;
const CONNECTION_GRACE_MS = 10_000;

function interruptedRenewal(error: unknown): boolean {
  return error instanceof TypeError ||
    (error instanceof DOMException && error.name === "TimeoutError") ||
    (error instanceof ApiError && (error.status === 0 || error.status === 408 ||
      error.status === 429 || (error.status >= 500 && error.status <= 599)));
}

/** Owns one read-only peer for a renewable viewer grant. */
export class MirrorVideoSession {
  private peer: RTCPeerConnection | null = null;
  private viewer: VscreenViewerSession | null = null;
  private disposed = false;
  private renewal: ReturnType<typeof setTimeout> | undefined;
  private stopWaitingForRenewal?: () => void;
  private expiry: ReturnType<typeof setTimeout> | undefined;
  private grantExpiresAt = 0;
  private renewalFailures = 0;
  private geometryRevision: number | undefined;
  private sourceFramePTS = 0;
  private sourceFrameTime = -Infinity;
  private metadataSeen = false;
  private stream: MediaStream | null = null;
  private track?: MediaStreamTrack;
  private published = false;
  private framePresented = false;
  private lastCompositorFrameAt: number | undefined;
  private firstFrameTimeout: ReturnType<typeof setTimeout> | undefined;
  private firstFrameKeyframe: ReturnType<typeof setTimeout> | undefined;
  private starting: Promise<void> | null = null;
  private closing?: Promise<void>;
  private readonly abort = new AbortController();
  private connectionGrace: ReturnType<typeof setTimeout> | undefined;
  private keyframePending = false;
  private metadataCheck?: { canRecover: boolean; transportInterrupted: boolean };
  private playbackProbeSupported = false;
  private playbackActivity = 0;
  private nextPlaybackProbeAt = Infinity;
  private playbackProbeSequence = 0;
  private pendingPlaybackProbe?: { sequence: number; deadline: number };

  constructor(
    private readonly options: {
      readonly api: VscreenApi;
      readonly binding: MirrorSourceBinding;
      readonly taskId?: string;
      readonly videoProfile?: MirrorVideoProfile;
      readonly iceAttempt?: "first" | "tls-relay" | "full";
      readonly callbacks: MirrorVideoCallbacks;
    },
  ) {}

  private publishStream(): void {
    if (
      !this.disposed &&
      !this.published &&
      this.metadataSeen &&
      this.stream
    ) {
      this.published = true;
      this.options.callbacks.stream(this.stream);
      this.options.callbacks.state("decoding");
    }
  }

  onFrame(stream: MediaStream, compositor = false): void {
    if (this.disposed || !this.published || this.stream !== stream) return;
    this.keyframePending = false;
    if (compositor) {
      this.lastCompositorFrameAt = Date.now();
      this.markPlaybackActivity();
    }
    if (this.framePresented) return;
    this.framePresented = true;
    this.clearFirstFrameWatch();
    this.options.callbacks.state("streaming");
  }

  private clearFirstFrameWatch(): void {
    clearTimeout(this.firstFrameTimeout);
    clearTimeout(this.firstFrameKeyframe);
    this.firstFrameTimeout = undefined;
    this.firstFrameKeyframe = undefined;
  }

  private checkConnectionGrace(peer: RTCPeerConnection): void {
    this.connectionGrace = undefined;
    if (this.disposed || peer.connectionState === "connected") return;
    const remaining = (this.lastCompositorFrameAt ?? -Infinity) + MIRROR_DISCONNECT_FRAME_GRACE_MS - Date.now();
    if (remaining > 0) {
      this.connectionGrace = setTimeout(() => this.checkConnectionGrace(peer), remaining);
    } else this.fail(new MirrorVideoError("transport"));
  }

  private watchFirstFrame(requestKeyframe: () => void): void {
    this.clearFirstFrameWatch();
    if (!this.framePresented) this.keyframePending = false;
    const canRecover = () => !this.disposed && !this.framePresented && this.connectionGrace === undefined &&
      (typeof document === "undefined" || document.visibilityState !== "hidden");
    if (!canRecover()) return;
    const attempt = (index: number) => {
      this.firstFrameKeyframe = undefined;
      if (!canRecover()) return;
      requestKeyframe();
      const next = index + 1;
      if (next < FIRST_FRAME_KEYFRAME_DELAYS_MS.length && canRecover()) {
        this.firstFrameKeyframe = setTimeout(
          () => attempt(next),
          FIRST_FRAME_KEYFRAME_DELAYS_MS[next]! - FIRST_FRAME_KEYFRAME_DELAYS_MS[index]!,
        );
      }
    };
    this.firstFrameTimeout = setTimeout(() => {
      this.firstFrameTimeout = undefined;
      if (canRecover()) this.fail(new MirrorVideoError("transport"));
    }, FIRST_FRAME_TIMEOUT_MS);
    this.firstFrameKeyframe = setTimeout(() => attempt(0), FIRST_FRAME_KEYFRAME_DELAYS_MS[0]);
  }

  private armGrant(expiresAt: string): void {
    const deadline = Date.parse(expiresAt);
    const shouldRenew = deadline > this.grantExpiresAt;
    const remaining = Math.max(0, deadline - Date.now());
    this.grantExpiresAt = deadline;
    this.renewalFailures = 0;
    clearTimeout(this.expiry);
    this.expiry = setTimeout(
      () => this.fail(new MirrorVideoError("transport")),
      remaining,
    );
    clearTimeout(this.renewal);
    // A credential-capped renewal can return the same deadline.
    if (shouldRenew) {
      const delay = Math.max(250, Math.min(GRANT_RENEW_INTERVAL_MS, remaining / 2));
      this.renewal = setTimeout(() => void this.renew(), delay);
    }
  }

  private async renew(): Promise<void> {
    if (this.disposed || !this.viewer || Date.now() >= this.grantExpiresAt) return;
    if (!onlineManager.isOnline()) {
      this.stopWaitingForRenewal ??= onlineManager.subscribe((online) => {
        if (!online || Date.now() >= this.grantExpiresAt) return;
        this.stopWaitingForRenewal?.();
        this.stopWaitingForRenewal = undefined;
        void this.renew();
      });
      return;
    }
    if (!this.metadataSeen) {
      this.renewal = setTimeout(() => void this.renew(), 1_000);
      return;
    }
    try {
      const signal = AbortSignal.any([this.abort.signal, AbortSignal.timeout(4_000)]);
      const grant = await this.options.api.renewMirrorSession(this.viewer, signal);
      if (this.disposed) return;
      if (Date.now() >= this.grantExpiresAt) return this.fail(new MirrorVideoError("transport"));
      if (!grant) throw new MirrorVideoError("viewer_revoked");
      this.armGrant(grant.expiresAt);
    } catch (error) {
      if (this.disposed) return;
      if (interruptedRenewal(error)) {
        const delay = Math.max(
          1000 * 2 ** Math.min(this.renewalFailures, 2),
          error instanceof ApiError ? error.retryAfterMs ?? 0 : 0,
        );
        this.renewalFailures += 1;
        if (Date.now() + delay < this.grantExpiresAt) {
          this.renewal = setTimeout(() => void this.renew(), delay);
        }
        return;
      }
      if (error instanceof VscreenScopeError || (error instanceof ApiError &&
          [401, 403, 404, 410].includes(error.status))) {
        this.fail(new MirrorVideoError(vscreenErrorReason(error) ?? "viewer_revoked"));
        return;
      }
      this.fail(error);
    }
  }

  private videoMetadataMessage(value: unknown): void {
    if (this.disposed || typeof value !== "string") return;
    if (this.pendingPlaybackProbe && value === `mirror:playback-ack:${this.pendingPlaybackProbe.sequence}`) {
      this.markPlaybackActivity();
      this.nextPlaybackProbeAt = Date.now() + PLAYBACK_PROBE_INTERVAL_MS;
      return;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(value);
    } catch (error) {
      if (error instanceof SyntaxError) return;
      throw error;
    }
    if (!raw || typeof raw !== "object") return;
    if ("type" in raw && raw.type === "mirror:error") {
      this.fail(
        new MirrorVideoError(
          "reason" in raw && typeof raw.reason === "string"
            ? raw.reason
            : "transport",
        ),
      );
      return;
    }
    if (
      !("geometry_revision" in raw) ||
      typeof raw.geometry_revision !== "number"
    )
      return;
    const metadata = parseVscreenVideoMetadata(raw, {
      binding: this.options.binding,
      geometryRevision: this.geometryRevision ?? this.options.binding.geometryRevision ?? raw.geometry_revision,
    });
    if (!metadata) {
      this.fail(new MirrorVideoError("source_gone"));
      return;
    }
    this.geometryRevision = metadata.geometryRevision;
    if (metadata.playbackProbe && !this.playbackProbeSupported) {
      this.playbackProbeSupported = true;
      this.deferPlaybackProbe();
    }
    if (metadata.ptsNanos > this.sourceFramePTS) {
      this.sourceFramePTS = metadata.ptsNanos;
      this.sourceFrameTime = Date.now();
      this.markPlaybackActivity();
    }
    this.metadataSeen = true;
    this.options.callbacks.metadata(metadata);
    this.publishStream();
  }

  private deferPlaybackProbe(): void {
    this.pendingPlaybackProbe = undefined;
    this.nextPlaybackProbeAt = Date.now() + PLAYBACK_IDLE_PROBE_MS;
  }

  private markPlaybackActivity(): void {
    if (!this.playbackProbeSupported) return;
    this.playbackActivity++;
    this.deferPlaybackProbe();
  }

  private probeIdlePlayback(peer: RTCPeerConnection, channel: RTCDataChannel, idle: boolean, decoding: boolean): void {
    if (this.framePresented && decoding && this.lastCompositorFrameAt === undefined) this.keyframePending = false;
    if (this.disposed || !this.playbackProbeSupported || !this.framePresented ||
        channel.readyState !== "open") return;
    if (decoding) return this.markPlaybackActivity();
    if (!idle) {
      // Hiding the page is not evidence that the path recovered. Keep the
      // probe ID during verification so a matching late reply can still count.
      if (!this.metadataCheck) this.deferPlaybackProbe();
      return;
    }
    if (this.metadataCheck) return;
    const now = Date.now();
    const pending = this.pendingPlaybackProbe;
    if (pending) {
      if (now >= pending.deadline) void this.confirmMetadataClose(peer, true);
      return;
    }
    if (now < this.nextPlaybackProbeAt) return;
    const sequence = ++this.playbackProbeSequence;
    try {
      channel.send(`mirror:playback-probe:${sequence}`);
      this.pendingPlaybackProbe = { sequence, deadline: now + PLAYBACK_PROBE_TIMEOUT_MS };
    } catch {
      void this.confirmMetadataClose(peer, true);
    }
  }

  private flushKeyframe(channel: RTCDataChannel): void {
    if (this.disposed || !this.keyframePending || channel.readyState !== "open" || channel.bufferedAmount > 0) return;
    try {
      channel.send("mirror:request-keyframe");
      this.keyframePending = false;
    } catch (error) {
      if (!(error instanceof DOMException) || error.name !== "InvalidStateError") this.fail(error);
    }
  }

  private failPlaybackTransport(): void {
    if (this.metadataCheck) {
      // A scoped status response can still confirm revocation.
      this.metadataCheck.canRecover = false;
    } else {
      this.fail(new MirrorVideoError("transport"));
    }
  }

  private async confirmMetadataClose(peer: RTCPeerConnection, fromIdleProbe = false): Promise<void> {
    if (this.disposed) return;
    if (this.metadataCheck) {
      if (!fromIdleProbe) this.metadataCheck.canRecover = false;
      return;
    }
    const viewer = this.viewer;
    if (!viewer || peer.connectionState !== "connected") {
      this.fail(new MirrorVideoError("transport"));
      return;
    }
    const check = { canRecover: fromIdleProbe, transportInterrupted: false };
    this.metadataCheck = check;
    const activityAtStart = this.playbackActivity;
    let reason = "transport";
    try {
      const signal = AbortSignal.any([this.abort.signal, AbortSignal.timeout(METADATA_CLOSE_CHECK_MS)]);
      const status = await this.options.api.getMirrorPlaybackStatus(viewer, signal);
      if (status?.state === "closed" || status?.state === "expired") reason = "viewer_revoked";
      else if (status?.state === "failed") {
        check.canRecover = false;
        reason = status.failureReason ?? "transport";
      }
    } catch (error) {
      const statusReason = vscreenErrorReason(error);
      // Older servers may return a bare conflict when the SDP has already been read.
      if (error instanceof VscreenScopeError ||
        (error instanceof ApiError && ([401, 403, 404, 410].includes(error.status) ||
          (error.status === 409 && statusReason !== null)))) {
        check.canRecover = false;
        reason = statusReason ?? "viewer_revoked";
      }
    }
    this.metadataCheck = undefined;
    if (check.canRecover && reason === "transport") {
      const recovered = peer.connectionState === "connected" &&
        (this.playbackActivity !== activityAtStart || check.transportInterrupted);
      // An idle probe belongs to the old path. Leave a temporary connection
      // loss to the grace timer and verify playback again after recovery.
      if (recovered || (check.transportInterrupted && this.connectionGrace !== undefined)) return;
    }
    this.fail(new MirrorVideoError(reason));
  }

  start(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    this.starting ??= this.run();
    return this.starting;
  }

  private async run(): Promise<void> {
    try {
      this.options.callbacks.state("preparing");
      const ice = await readMirrorIceConfig({
        read: (signal) => this.options.api.getIceConfig(signal),
        signal: this.abort.signal,
        connectivity: onlineManager,
      });
      if (this.disposed) return;
      if (!ice || typeof RTCPeerConnection === "undefined")
        throw new MirrorVideoError("webrtc_unavailable");
      const iceServers = peerIceServers(ice.iceServers);
      const { iceAttempt } = this.options;
      const tlsRelay = iceAttempt === "tls-relay" ? tlsRelayIceServers(iceServers) : [];
      const relayOnly = tlsRelay.length > 0 || ice.iceTransportPolicy === "relay";
      const candidates = iceAttempt === "first" && !relayOnly ? firstMirrorIceServers(iceServers) : iceServers;
      const peer = new RTCPeerConnection({
        iceServers: tlsRelay.length ? tlsRelay : candidates,
        iceTransportPolicy: relayOnly ? "relay" : "all",
      });
      this.peer = peer;
      peer.addTransceiver("video", { direction: "recvonly" });
      const dataChannel = peer.createDataChannel("mirror-metadata", { ordered: true });
      dataChannel.bufferedAmountLowThreshold = 0;
      const flushKeyframe = () => {
        if (peer.connectionState === "connected") this.flushKeyframe(dataChannel);
      };
      const requestKeyframe = () => {
        this.keyframePending = true;
        flushKeyframe();
      };
      const watchFirstFrame = () => this.watchFirstFrame(requestKeyframe);
      dataChannel.onopen = flushKeyframe;
      dataChannel.onbufferedamountlow = flushKeyframe;
      observeMirrorVideoStats(peer, this.abort.signal, {
        publish: this.options.callbacks.statistics,
        playback: {
          active: () => this.published && peer.connectionState === "connected",
          sourceAdvancing: () => Date.now() - this.sourceFrameTime <= RECENT_SOURCE_FRAME_MS,
          presentationStalled: () => this.lastCompositorFrameAt !== undefined &&
            Date.now() - this.lastCompositorFrameAt >= PRESENTATION_GAP_MS,
          probeIdle: (idle, decoding) => this.probeIdlePlayback(peer, dataChannel, idle, decoding),
          requestKeyframe: () => {
            // Startup recovery is owned by the bounded first-frame schedule.
            if (this.framePresented) requestKeyframe();
          },
          stalled: () => {
            if (this.framePresented) this.failPlaybackTransport();
          },
        },
      });
      peer.ontrack = (event) => {
        // This peer has one receive-only transceiver. Further events must not
        // replace the stream already handed to the compositor.
        if (event.track === this.track) return;
        if (this.disposed || this.track) {
          event.track.stop();
          return;
        }
        this.track = event.track;
        this.stream = event.streams[0] ?? new MediaStream([event.track]);
        event.track.onended = () => {
          if (this.metadataCheck) this.metadataCheck.canRecover = false;
          else this.fail(new MirrorVideoError("source_gone"));
        };
        this.publishStream();
      };
      peer.onconnectionstatechange = () => {
        if (this.disposed) return;
        if (this.metadataCheck && !this.metadataCheck.canRecover) return;
        if (peer.connectionState === "connected") {
          this.options.callbacks.connected?.();
          if (!this.framePresented && !this.published) this.options.callbacks.state("decoding");
          const recovering = this.connectionGrace !== undefined;
          clearTimeout(this.connectionGrace);
          this.connectionGrace = undefined;
          if (recovering) {
            watchFirstFrame();
            this.deferPlaybackProbe();
            if (this.framePresented) requestKeyframe();
          }
          flushKeyframe();
          return;
        }
        if (peer.connectionState === "disconnected") {
          if (this.metadataCheck) this.metadataCheck.transportInterrupted = true;
          this.keyframePending = false;
          if (this.connectionGrace !== undefined) return;
          this.connectionGrace = setTimeout(() => this.checkConnectionGrace(peer), CONNECTION_GRACE_MS);
          watchFirstFrame();
          return;
        }
        if (
          peer.connectionState === "failed" ||
          peer.connectionState === "closed"
        )
          this.failPlaybackTransport();
      };
      dataChannel.onmessage = (event: MessageEvent<unknown>) =>
        this.videoMetadataMessage(event.data);
      dataChannel.onclose = () => void this.confirmMetadataClose(peer);
      dataChannel.onerror = () => void this.confirmMetadataClose(peer);
      this.options.callbacks.state("negotiating");
      const createdOffer = await peer.createOffer();
      if (this.disposed) return;
      const receiveOffer = await prepareVscreenReceiveOffer(createdOffer, {
        signal: this.abort.signal,
        preferText: this.options.videoProfile === "text",
      });
      if (this.disposed) return;
      await peer.setLocalDescription(receiveOffer);
      if (this.disposed) return;
      await gatherPeerIce(peer, this.abort.signal);
      if (this.disposed) return;
      const viewerId = crypto.randomUUID();
      const created = await sendMirrorOfferWhenOnline({
        connectivity: onlineManager,
        signal: this.abort.signal,
        send: () => {
          const offer = peer.localDescription;
          if (!offer?.sdp || offer.type !== "offer") throw new MirrorVideoError("transport");
          return this.options.api.createMirrorSession({
            viewerId,
            taskId: this.options.taskId,
            offer: { type: "offer", sdp: offer.sdp },
            binding: this.options.binding,
            videoProfile: this.options.videoProfile,
          });
        },
      });
      if (!created?.viewerGrant)
        throw new MirrorVideoError("viewer_revoked");
      this.viewer = {
        sessionId: created.id,
        viewerId,
        binding: this.options.binding,
      };
      if (this.disposed) {
        await this.closeRemote();
        return;
      }
      this.options.callbacks.session?.(created.id);
      this.armGrant(created.viewerGrant.expiresAt);
      const answer = await waitForMirrorAnswer({
        api: this.options.api,
        viewer: this.viewer,
        signal: this.abort.signal,
        quality: this.options.callbacks.quality,
      });
      if (this.disposed) return;
      await peer.setRemoteDescription(answer);
      if (!this.disposed && !this.framePresented) {
        if (typeof document !== "undefined") {
          document.addEventListener("visibilitychange", watchFirstFrame, { signal: this.abort.signal });
        }
        watchFirstFrame();
      }
    } catch (error) {
      this.fail(error instanceof MirrorIceConfigUnavailable ? new MirrorVideoError("webrtc_unavailable") : error);
    }
  }

  private fail(error: unknown): void {
    if (this.disposed) return;
    const reason = error instanceof MirrorVideoError ? error.reason : vscreenErrorReason(error);
    const accessDenied = error instanceof VscreenScopeError ||
      (error instanceof ApiError && [401, 403, 404, 410].includes(error.status));
    this.options.callbacks.state("failed", reason ?? (accessDenied ? "viewer_revoked" : "transport"));
    void this.close();
  }

  private async closeRemote(): Promise<void> {
    const viewer = this.viewer;
    this.viewer = null;
    if (!viewer) return;
    try {
      await this.options.api.closeMirrorSession(viewer);
    } catch (error) {
      if (error instanceof Error)
        console.warn("Mirror viewer cleanup failed", { name: error.name });
      else throw error;
    }
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.disposed = true;
    this.closing = Promise.resolve(this.starting).then(() => this.closeRemote());
    this.abort.abort();
    clearTimeout(this.renewal);
    this.stopWaitingForRenewal?.();
    this.stopWaitingForRenewal = undefined;
    clearTimeout(this.expiry);
    clearTimeout(this.connectionGrace);
    this.clearFirstFrameWatch();
    this.connectionGrace = undefined;
    this.keyframePending = false;
    if (this.track) {
      this.track.onended = null;
      this.track.stop();
    }
    this.peer?.close();
    this.peer = null;
    this.stream = null;
    this.options.callbacks.stream(null);
    this.options.callbacks.metadata(null);
    return this.closing;
  }
}
