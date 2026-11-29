import { observeMirrorVideoStats as observeStats } from "@multica/core/runtimes/mirror-video-stats";

export type { MirrorVideoStats } from "@multica/core/runtimes/mirror-video-stats";

export function observeMirrorVideoStats(
  peer: Pick<RTCPeerConnection, "getStats">,
  signal: AbortSignal,
  callbacks: Parameters<typeof observeStats>[2],
) {
  const page = typeof document === "undefined" ? undefined : document;
  observeStats(peer, signal, { ...callbacks, visibility: {
    visible: () => page?.visibilityState === "visible",
    subscribe: (reset, owner) => page?.addEventListener("visibilitychange", reset, { signal: owner }),
  } });
}
