import { NativeModules } from "react-native";
import type { NativePeerConnectionConstructor } from "./native-workspace-rtc-types";

export type { NativeDataChannel, NativePeerConnection } from "./native-workspace-rtc-types";

let loader: Promise<NativePeerConnectionConstructor | undefined> | undefined;

export function canUseNativePeerConnection(): boolean {
  return Boolean(NativeModules.WebRTCModule);
}

export function loadNativePeerConnection(): Promise<NativePeerConnectionConstructor | undefined> {
  if (!canUseNativePeerConnection()) return Promise.resolve(undefined);
  loader ??= import("react-native-webrtc").then(
    ({ RTCPeerConnection: Peer }) => typeof Peer === "function" ? Peer : undefined,
    () => undefined,
  );
  return loader;
}
