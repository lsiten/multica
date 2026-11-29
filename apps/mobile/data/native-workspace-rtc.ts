import type { NativePeerConnectionConstructor } from "./native-workspace-rtc-types";

export type { NativeDataChannel, NativePeerConnection } from "./native-workspace-rtc-types";

// Metro selects the .native implementation for installed iOS and Android clients.
export function canUseNativePeerConnection(): boolean {
  return false;
}

export async function loadNativePeerConnection(): Promise<NativePeerConnectionConstructor | undefined> {
  return undefined;
}
