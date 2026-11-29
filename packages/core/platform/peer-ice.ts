type GatheringEvent = "icecandidate" | "icegatheringstatechange";

export type IceGatheringPeer = {
  readonly iceGatheringState: string;
  readonly localDescription: { readonly sdp?: string } | null;
  addEventListener(type: GatheringEvent, listener: () => void): void;
  removeEventListener(type: GatheringEvent, listener: () => void): void;
};

type PartialDescriptionWindow = {
  readonly afterMs: number;
  readonly relayOnly: boolean;
};

const RELAY_CANDIDATE_GRACE_MS = 1_000;
const GATHERING_TIMEOUT_MS = 20_000;
const candidateLine = /^a=candidate:\S+(?:[ \t]+\S+){5}[ \t]+typ[ \t]+(host|srflx|prflx|relay)(?=[ \t\r\n]|$)/gm;
const tlsRelayOnHTTPSPort = /^turns:[^?]+:443(?:\?transport=tcp)?$/i;

export function tlsRelayIceServers<T extends { readonly urls: string | readonly string[]; readonly username?: string; readonly credential?: string }>(servers: readonly T[]) {
  return servers.flatMap(({ urls, ...server }) => {
    if (!server.username || !server.credential) return [];
    const relayUrls = (typeof urls === "string" ? [urls] : urls).filter((url) => tlsRelayOnHTTPSPort.test(url));
    return relayUrls.length ? [{ ...server, urls: relayUrls }] : [];
  });
}

export function gatherPeerIce(peer: IceGatheringPeer, signal: AbortSignal, options?: {
  readonly timeoutMs?: number;
  readonly partialWindow?: PartialDescriptionWindow;
}): Promise<void> {
  const timeoutMs = options?.timeoutMs ?? GATHERING_TIMEOUT_MS;
  const partialWindow = options?.partialWindow;
  return new Promise((resolve, reject) => {
    let grace: ReturnType<typeof setTimeout> | undefined;
    let partialWindowElapsed = false;
    const cleanup = () => {
      clearTimeout(deadline);
      clearTimeout(grace);
      clearTimeout(partialTimer);
      peer.removeEventListener("icegatheringstatechange", check);
      peer.removeEventListener("icecandidate", check);
      signal.removeEventListener("abort", abort);
    };
    const finish = () => {
      cleanup();
      resolve();
    };
    const abort = () => {
      cleanup();
      reject(signal.reason ?? new DOMException("ICE gathering canceled", "AbortError"));
    };
    const hasCandidate = (relayOnly: boolean) => {
      const sdp = peer.localDescription?.sdp ?? "";
      for (const candidate of sdp.matchAll(candidateLine)) {
        if (!relayOnly || candidate[1] === "relay") return true;
      }
      return false;
    };
    const check = () => {
      if (peer.iceGatheringState === "complete" || (partialWindowElapsed && partialWindow && hasCandidate(partialWindow.relayOnly))) {
        finish();
      } else if (grace === undefined && hasCandidate(true)) {
        // Keep a short window for direct candidates while another TURN transport may still be blocked.
        grace = setTimeout(finish, RELAY_CANDIDATE_GRACE_MS);
      }
    };
    const timedOut = () => {
      cleanup();
      reject(new DOMException("ICE gathering timed out", "TimeoutError"));
    };
    const deadline = setTimeout(timedOut, timeoutMs);
    const partialTimer = partialWindow && setTimeout(() => {
      partialWindowElapsed = true;
      check();
    }, partialWindow.afterMs);
    peer.addEventListener("icegatheringstatechange", check);
    peer.addEventListener("icecandidate", check);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    else if (timeoutMs <= 0) timedOut();
    else check();
  });
}
