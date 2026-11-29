// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { gatherTaskMirrorIce } from "./task-mirror-ice";

const offer = "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 102\r\n";
const hostCandidate = "a=candidate:1 1 udp 2122260223 192.0.2.1 42000 typ host\r\n";
const relayCandidate = "a=candidate:2 1 udp 16777215 192.0.2.2 42001 typ relay raddr 0.0.0.0 rport 0\r\n";

class NativeGatheringPeer extends EventTarget {
  iceGatheringState = "gathering";
  localDescription = { sdp: offer };

  candidate(line: string) {
    this.localDescription = { sdp: this.localDescription.sdp + line };
    this.dispatchEvent(new Event("icecandidate"));
  }
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it.each(["before", "during"] as const)("unblocks the mirror offer with TURN when a candidate arrived %s the wait", async (arrival) => {
  const peer = new NativeGatheringPeer();
  const sent = vi.fn();
  if (arrival === "before") peer.candidate(relayCandidate);
  const pending = gatherTaskMirrorIce(peer, new AbortController().signal, "all")
    .then(() => sent(peer.localDescription.sdp));
  if (arrival === "during") peer.candidate(relayCandidate);
  await vi.advanceTimersByTimeAsync(999);
  expect(sent).not.toHaveBeenCalled();
  peer.candidate(hostCandidate);
  await vi.advanceTimersByTimeAsync(1);

  expect(sent).toHaveBeenCalledExactlyOnceWith(offer + relayCandidate + hostCandidate);
  await pending;
});

it("sends a partial offer at five seconds when it has a direct candidate and permits direct routes", async () => {
  const peer = new NativeGatheringPeer();
  const pending = gatherTaskMirrorIce(peer, new AbortController().signal, "all");
  peer.candidate(hostCandidate);
  await vi.advanceTimersByTimeAsync(5_000);
  await expect(pending).resolves.toBeUndefined();
});

it.each(["late relay", "no relay"] as const)("keeps relay-only signaling open after the partial offer window with %s", async (route) => {
  const peer = new NativeGatheringPeer();
  const pending = gatherTaskMirrorIce(peer, new AbortController().signal, "relay");
  const sent = vi.fn();
  const observed = pending.then(() => "offer", (error: unknown) => {
    if (error instanceof DOMException) return error.name;
    throw error;
  });
  void observed.then(sent);
  peer.candidate(hostCandidate);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(sent).not.toHaveBeenCalled();

  if (route === "late relay") {
    peer.candidate(relayCandidate);
    await expect(observed).resolves.toBe("offer");
  } else {
    await vi.advanceTimersByTimeAsync(15_000);
    await expect(observed).resolves.toBe("TimeoutError");
  }
});

it("cancels an offer while its relay candidate is in the direct-candidate grace window", async () => {
  const peer = new NativeGatheringPeer();
  const controller = new AbortController();
  const pending = gatherTaskMirrorIce(peer, controller.signal, "all");
  const canceled = expect(pending).rejects.toMatchObject({ name: "AbortError" });
  peer.candidate(relayCandidate);
  controller.abort();
  await canceled;
  expect(vi.getTimerCount()).toBe(0);
});
