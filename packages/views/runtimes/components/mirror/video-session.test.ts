// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import type { VscreenApi } from "@multica/core/api";
import { MirrorVideoSession } from "./video-session";
import { binding, Peer } from "./video-session-test-fixture";

afterEach(() => {
  vi.unstubAllGlobals();
  Peer.latest = null;
});

const receiveSDP =
  "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=recvonly\r\na=rtpmap:96 H264/90000\r\na=fmtp:96 profile-level-id=42e01f;packetization-mode=1;level-asymmetry-allowed=1\r\n";

it("sends the queried receive capability through the actual session offer", async () => {
  class ReceiverPeer extends Peer {
    override createOffer = async () => ({ type: "offer", sdp: receiveSDP });
  }
  vi.stubGlobal("RTCPeerConnection", ReceiverPeer);
  vi.stubGlobal("navigator", {
    mediaCapabilities: {
      decodingInfo: vi.fn().mockResolvedValue({ supported: true, smooth: true }),
    },
  });
  const createMirrorSession = vi.fn().mockResolvedValue(null);
  const api = {
    getIceConfig: vi.fn().mockResolvedValue({ iceServers: [] }),
    createMirrorSession,
  } as unknown as VscreenApi;
  const session = new MirrorVideoSession({
    api,
    binding,
    callbacks: { state: vi.fn(), stream: vi.fn(), metadata: vi.fn() },
  });
  await session.start();
  expect(Peer.latest?.localDescription).toEqual({
    type: "offer",
    sdp: receiveSDP.replace(
      "level-asymmetry-allowed=1",
      "level-asymmetry-allowed=1;max-recv-level=e028",
    ),
  });
  expect(createMirrorSession.mock.calls[0]?.[0].offer.sdp).toContain(
    "max-recv-level=e028",
  );
  await session.close();
});

it("closing during capability lookup never creates a remote session", async () => {
  class ReceiverPeer extends Peer {
    override createOffer = async () => ({ type: "offer", sdp: receiveSDP });
  }
  vi.stubGlobal("RTCPeerConnection", ReceiverPeer);
  const query = vi.fn(() => new Promise(() => {}));
  vi.stubGlobal("navigator", { mediaCapabilities: { decodingInfo: query } });
  const createMirrorSession = vi.fn();
  const api = {
    getIceConfig: vi.fn().mockResolvedValue({ iceServers: [] }),
    createMirrorSession,
  } as unknown as VscreenApi;
  const session = new MirrorVideoSession({
    api,
    binding,
    callbacks: { state: vi.fn(), stream: vi.fn(), metadata: vi.fn() },
  });
  const starting = session.start();
  await vi.waitFor(() => expect(query).toHaveBeenCalled());
  await session.close();
  await starting;
  expect(Peer.latest?.localDescription.sdp).toBe("v=0");
  expect(createMirrorSession).not.toHaveBeenCalled();
  expect(Peer.latest?.closed).toBe(true);
});
