import type { RTCPeerConnection } from "react-native-webrtc";
import { MIRROR_DISCONNECT_FRAME_GRACE_MS, MIRROR_FIRST_FRAME_KEYFRAME_DELAY_MS } from "@multica/core/runtimes/mirror-video-stats";

const NEGOTIATION_TIMEOUT_MS = 60_000;
const FIRST_FRAME_TIMEOUT_MS = 22_000;
const RECOVERY_TIMEOUT_MS = 10_000;
const RECOVERED_FRAME_TIMEOUT_MS = 15_000;
const RECONNECT_REARM_MS = 10_000;

export class TaskMirrorPlayback {
  private negotiationDeadline?: ReturnType<typeof setTimeout>;
  private frameDeadline?: ReturnType<typeof setTimeout>;
  private firstKeyframe?: ReturnType<typeof setTimeout>;
  private recoveryDeadline?: ReturnType<typeof setTimeout>;
  private firstFrameAt?: number;
  private lastDecodedFrameAt = -Infinity;
  private closed = false;

  constructor(private readonly callbacks: {
    readonly transportFailed: () => void;
    readonly requestKeyframe: () => void;
  }, private readonly isReconnect = false) {
    this.negotiationDeadline = setTimeout(() => this.fail(), NEGOTIATION_TIMEOUT_MS);
  }

  get playing(): boolean { return this.firstFrameAt !== undefined && !this.closed; }

  get canReconnect(): boolean {
    return !this.isReconnect ||
      (this.firstFrameAt !== undefined && performance.now() - this.firstFrameAt >= RECONNECT_REARM_MS);
  }

  answerApplied(): void {
    if (this.closed || this.negotiationDeadline === undefined) return;
    clearTimeout(this.negotiationDeadline);
    this.negotiationDeadline = undefined;
    if (this.firstFrameAt === undefined) {
      this.firstKeyframe = setTimeout(() => this.callbacks.requestKeyframe(), MIRROR_FIRST_FRAME_KEYFRAME_DELAY_MS);
      this.frameDeadline = setTimeout(() => this.fail(), FIRST_FRAME_TIMEOUT_MS);
    }
  }

  receivedDimensions(width: number, height: number): boolean {
    // RTCView renders a synthetic 2x2 frame when binding a track on iOS.
    if (width === 2 && height === 2) return false;
    if (this.closed || this.firstFrameAt !== undefined || !Number.isFinite(width) || !Number.isFinite(height) ||
        width <= 0 || height <= 0) return false;
    this.firstFrameAt = performance.now();
    this.answerApplied();
    this.clearFrameWatch();
    return true;
  }

  decodedFrame(): void {
    if (this.playing) this.lastDecodedFrameAt = Date.now();
  }

  connectionChanged(state: RTCPeerConnection["connectionState"]): void {
    if (this.closed) return;
    if (state === "failed" || state === "closed") {
      this.fail();
    } else if (state === "disconnected" && this.negotiationDeadline === undefined && this.recoveryDeadline === undefined) {
      this.clearFrameWatch();
      this.recoveryDeadline = setTimeout(this.checkRecoveryDeadline, RECOVERY_TIMEOUT_MS);
    } else if (state === "connected" && this.recoveryDeadline !== undefined) {
      clearTimeout(this.recoveryDeadline);
      this.recoveryDeadline = undefined;
      if (this.firstFrameAt === undefined) this.frameDeadline = setTimeout(() => this.fail(), RECOVERED_FRAME_TIMEOUT_MS);
      this.callbacks.requestKeyframe();
    }
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.negotiationDeadline);
    this.clearFrameWatch();
    clearTimeout(this.recoveryDeadline);
  }

  private clearFrameWatch(): void {
    clearTimeout(this.firstKeyframe);
    clearTimeout(this.frameDeadline);
  }

  private readonly checkRecoveryDeadline = () => {
    const remaining = this.lastDecodedFrameAt + MIRROR_DISCONNECT_FRAME_GRACE_MS - Date.now();
    if (remaining > 0) this.recoveryDeadline = setTimeout(this.checkRecoveryDeadline, remaining);
    else this.fail();
  };

  private fail(): void {
    if (this.closed) return;
    this.close();
    this.callbacks.transportFailed();
  }
}
