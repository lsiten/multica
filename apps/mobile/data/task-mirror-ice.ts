import { gatherPeerIce, type IceGatheringPeer } from "@multica/core/platform/peer-ice";

export function gatherTaskMirrorIce(peer: IceGatheringPeer, signal: AbortSignal, policy: "all" | "relay"): Promise<void> {
  return gatherPeerIce(peer, signal, { partialWindow: { afterMs: 5_000, relayOnly: policy === "relay" } });
}
