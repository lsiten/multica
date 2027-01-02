export interface VscreenReceiveTarget {
  width: number;
  height: number;
  bitrate: number;
  framerate: number;
}
export interface VscreenReceiveCapabilityQuery {
  type: "webrtc";
  video: VscreenReceiveTarget & { contentType: string };
}
export interface VscreenReceiveOfferOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Probe H264 level 5.0 at 2560×1440 / 20 fps / 20 Mbps only when explicitly true; falls back to level 4.0. */
  preferText?: boolean;
  /** Sender ceiling for regular modes. Text mode always probes its full ceiling. */
  target?: VscreenReceiveTarget;
  decodingInfo?: (configuration: VscreenReceiveCapabilityQuery) => Promise<{ supported: boolean; smooth: boolean }>;
}
/** A bounded receive-capability estimate; does not certify sustained rendering. */
export declare function prepareVscreenReceiveOffer<T extends { type: string; sdp?: string }>(offer: T, options?: VscreenReceiveOfferOptions): Promise<T>;
