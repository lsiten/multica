import { parseVscreenVideoMetadata } from "@multica/core/api/vscreen-mirror";
import type { MirrorSourceBinding } from "@multica/core/types/vscreen";

type RemoteTrack = { readonly readyState?: string; stop(): void };
type TrackListener = (event: { readonly track: RemoteTrack }) => void;
type RemoteStream = {
  addEventListener(type: "removetrack", listener: TrackListener): void;
  removeEventListener(type: "removetrack", listener: TrackListener): void;
};

// A peer receives exactly one video track. The track and its source metadata
// can arrive in either order, including after the viewer has been replaced.
export class TaskMirrorMedia {
  private track?: RemoteTrack;
  private publish?: () => void;
  private verified = false;

  constructor(
    private readonly binding: MirrorSourceBinding,
    private readonly signal: AbortSignal,
    private readonly reject: () => void,
  ) {
    signal.addEventListener("abort", () => {
      this.publish = undefined;
      this.track?.stop();
    }, { once: true });
  }

  receive(track: RemoteTrack, publish: () => void, stream?: RemoteStream): void {
    if (track === this.track) return;
    if (this.signal.aborted || this.track) {
      track.stop();
      return;
    }
    this.track = track;
    if (stream) {
      // React Native WebRTC reports remote track removal on the stream. A
      // connected data channel can still acknowledge probes after that point.
      const removed: TrackListener = (event) => {
        if (!this.signal.aborted && event.track === track) this.reject();
      };
      stream.addEventListener("removetrack", removed);
      this.signal.addEventListener("abort", () => stream.removeEventListener("removetrack", removed), { once: true });
    }
    this.publish = publish;
    this.showWhenVerified();
  }

  metadata(raw: object) {
    if (this.signal.aborted) return null;
    const metadata = "geometry_revision" in raw && typeof raw.geometry_revision === "number"
      ? parseVscreenVideoMetadata(raw, { binding: this.binding, geometryRevision: raw.geometry_revision })
      : null;
    if (!metadata) {
      this.reject();
      return null;
    }
    this.verified = true;
    this.showWhenVerified();
    return this.signal.aborted ? null : metadata;
  }

  private showWhenVerified(): void {
    if (this.signal.aborted) return;
    if (this.track?.readyState === "ended") return this.reject();
    if (!this.verified || !this.publish) return;
    const publish = this.publish;
    this.publish = undefined;
    publish();
  }
}
