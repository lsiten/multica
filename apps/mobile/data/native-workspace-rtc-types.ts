import type { RTCPeerConnection } from "react-native-webrtc";

export type NativePeerConnection = RTCPeerConnection;
export type NativeDataChannel = ReturnType<RTCPeerConnection["createDataChannel"]>;
export type NativePeerConnectionConstructor = typeof RTCPeerConnection;
