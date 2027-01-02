import { act, cleanup, renderHook } from "@testing-library/react";
import { onlineManager } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiClient, setApiInstance } from "@multica/core/api";
import { useVideoSession } from "./use-video-session";
import { useMirrorQualityHandoff } from "./use-mirror-quality-handoff";
import { binding, mirrorSignaling, Peer, scope, sourceWire } from "./video-session-test-fixture";

// Closing a viewer can finish after unmount. Keep its signaling transport
// bound to that client for the whole lifetime of the async cleanup.
function installMirrorApi(vscreenFetch: typeof globalThis.fetch) {
  setApiInstance(new ApiClient(scope.backendIdentity, { vscreenFetch }));
}

afterEach(async () => {
  cleanup();
  await vi.advanceTimersByTimeAsync(0);
  onlineManager.setOnline(true);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Peer.latest = null;
});

const metadataPacket = {
  type: "mirror:video-meta",
  source_binding: sourceWire,
  geometry_revision: 1,
  pts_nanos: 100,
  quality: { width: 640, height: 360, fps: 10, bitrate: 1_000_000, max_level_idc: 31 },
};
const metadata = JSON.stringify(metadataPacket);

function receiveVideoTrack(peer: Peer): void {
  peer.ontrack?.({
    streams: [new MediaStream()],
    track: { onended: null, stop: vi.fn() },
  });
}

async function advancePlaybackClock(milliseconds: number): Promise<void> {
  await act(async () => { await vi.advanceTimersByTimeAsync(milliseconds); });
}

it("advertises verified text decoding in the actual offer and waits for the matching geometry", async () => {
  vi.useFakeTimers();
  const sdp = [
    "v=0", "m=video 9 UDP/TLS/RTP/SAVPF 96", "a=recvonly", "a=rtpmap:96 H264/90000",
    "a=fmtp:96 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f", "",
  ].join("\r\n");
  class TextPeer extends Peer {
    override localDescription = { type: "offer", sdp };
  }
  vi.stubGlobal("RTCPeerConnection", TextPeer);
  vi.stubGlobal("MediaStream", class { getTracks() { return []; } });
  const decodingInfo = vi.fn().mockResolvedValue({ supported: true, smooth: true });
  vi.stubGlobal("navigator", { mediaCapabilities: { decodingInfo } });
  const fetch = vi.fn(mirrorSignaling().respond);
  installMirrorApi(fetch);
  const currentSource = { ...binding, geometryRevision: 2 };
  const { result } = renderHook(() => useVideoSession(scope, currentSource, 0, "text"));
  await advancePlaybackClock(0);
  const peer = Peer.latest;
  if (!peer) throw new Error("Missing text viewer");
  const request = fetch.mock.calls.find(([, init]) => init?.method === "POST");
  expect(JSON.parse(String(request?.[1]?.body))).toMatchObject({
    video_profile: "clear", prefer_text: true, offer: { sdp: expect.stringContaining("max-recv-level=e032") },
  });
  act(() => peer.onconnectionstatechange?.());
  expect(result.current.state).toBe("decoding");
  act(() => {
    receiveVideoTrack(peer);
    peer.channels.get("mirror-metadata")?.onmessage?.({ data: metadata });
  });
  expect(result.current).toMatchObject({ state: "failed", reason: "source_gone", stream: null });
});

it("times session creation, the first connection and presentation independently for each attempt", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("RTCPeerConnection", Peer);
  vi.stubGlobal("MediaStream", class { getTracks() { return []; } });
  installMirrorApi(mirrorSignaling().respond);
  const { result, rerender, unmount } = renderHook(
    (retry: number) => useVideoSession(scope, binding, retry),
    { initialProps: 0 },
  );
  await advancePlaybackClock(0);
  const peer = Peer.latest;
  if (!peer) throw new Error("Missing viewer");
  expect(result.current).toMatchObject({ sessionMs: 0, connectedMs: undefined, firstFrameMs: null });
  await advancePlaybackClock(85);
  act(() => peer.onconnectionstatechange?.());
  expect(result.current).toMatchObject({ connectedMs: 85, firstFrameMs: null });
  await advancePlaybackClock(400);
  act(() => {
    peer.onconnectionstatechange?.();
    receiveVideoTrack(peer);
    peer.channels.get("mirror-metadata")?.onmessage?.({ data: metadata });
  });
  act(() => result.current.onFrame());
  expect(result.current).toMatchObject({ sessionMs: 0, connectedMs: 85, firstFrameMs: 485 });
  rerender(1);
  await advancePlaybackClock(0);
  expect(result.current).toMatchObject({ sessionMs: 0, connectedMs: undefined, firstFrameMs: null });
  unmount();
});

it.each(["track", "metadata"] as const)("keeps one bound receiver when %s arrives first and releases late media on revocation", async (first) => {
  vi.useFakeTimers();
  vi.stubGlobal("RTCPeerConnection", Peer);
  vi.stubGlobal("MediaStream", class { getTracks() { return []; } });
  const fetch = vi.fn(mirrorSignaling().respond);
  installMirrorApi(fetch);
  const { result, unmount } = renderHook(() => useVideoSession(scope, binding, 0));
  await advancePlaybackClock(0);
  const peer = Peer.latest;
  if (!peer) throw new Error("Expected a viewer to negotiate");
  const close = vi.spyOn(peer, "close");
  const channel = peer.channels.get("mirror-metadata");
  const stream = new MediaStream();
  const track = { onended: null, stop: vi.fn() };
  const duplicate = { onended: null, stop: vi.fn() };
  const receiveTrack = () => peer.ontrack?.({ streams: [stream], track });
  const receiveMeta = () => channel?.onmessage?.({ data: metadata });
  act(first === "track" ? receiveTrack : receiveMeta);
  expect(result.current.stream).toBeNull();
  act(first === "track" ? receiveMeta : receiveTrack);
  expect(result.current.stream).toBe(stream);
  act(() => {
    receiveTrack();
    peer.ontrack?.({ streams: [new MediaStream()], track: duplicate });
    result.current.onFrame();
  });
  expect(duplicate.stop).toHaveBeenCalledOnce();
  expect(track.stop).not.toHaveBeenCalled();
  expect(result.current.state).toBe("streaming");
  act(() => channel?.onmessage?.({ data: JSON.stringify({ type: "mirror:error", reason: "viewer_revoked" }) }));
  expect(result.current).toMatchObject({ state: "failed", reason: "viewer_revoked", stream: null, metadata: null });
  expect(result.current.sessionId).toBeUndefined();
  expect(track.stop).toHaveBeenCalledOnce();
  const late = { onended: null, stop: vi.fn() };
  act(() => {
    peer.ontrack?.({ streams: [new MediaStream()], track: late });
    peer.connectionState = "disconnected";
    peer.onconnectionstatechange?.();
    receiveMeta();
  });
  expect(late.stop).toHaveBeenCalledOnce();
  expect(result.current.stream).toBeNull();
  unmount();
  await advancePlaybackClock(0);
  expect(close).toHaveBeenCalledOnce();
  expect(track.stop).toHaveBeenCalledOnce();
  expect(fetch.mock.calls.filter(([, init]) => init?.method === "DELETE")).toHaveLength(1);
  expect(vi.getTimerCount()).toBe(0);
});

it("replaces the viewer when geometry changes within the same capture generation", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("RTCPeerConnection", Peer);
  vi.stubGlobal("MediaStream", class { getTracks() { return []; } });
  const signaling = mirrorSignaling();
  installMirrorApi(vi.fn(signaling.respond));
  const { result, rerender, unmount } = renderHook(
    ({ source }) => useVideoSession(scope, source, 0),
    { initialProps: { source: { ...binding, geometryRevision: 1 } } },
  );
  await advancePlaybackClock(0);
  const initial = Peer.latest;
  if (!initial) throw new Error("Missing initial mirror peer");
  act(() => {
    receiveVideoTrack(initial);
    initial.channels.get("mirror-metadata")?.onmessage?.({ data: metadata });
  });
  act(() => result.current.onFrame());
  const staleFrame = result.current.onFrame;

  rerender({ source: { ...binding, geometryRevision: 2 } });
  await advancePlaybackClock(0);
  const rebound = Peer.latest;
  if (!rebound || rebound === initial) throw new Error("Geometry revision did not replace the viewer");
  expect(initial.closed).toBe(true);
  expect(signaling.sessionNumber).toBe(2);
  expect(result.current.stream).toBeNull();
  act(() => staleFrame());
  expect(result.current.stream).toBeNull();
  act(() => {
    receiveVideoTrack(rebound);
    rebound.channels.get("mirror-metadata")?.onmessage?.({ data: JSON.stringify({ ...metadataPacket, geometry_revision: 2 }) });
  });
  act(() => result.current.onFrame());
  expect(result.current.state).toBe("streaming");
  unmount();
  await advancePlaybackClock(0);
});

it.each([
  { provider: "Cloudflare", policy: "all", usePrimary: true },
  { provider: "Cloudflare", policy: "relay", usePrimary: false },
  { provider: "custom", policy: "all", usePrimary: false },
] as const)("uses the expected first and recovery routes for $provider TURN with policy $policy", async ({ provider, policy, usePrimary }) => {
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  const turnHost = provider === "Cloudflare" ? "turn.cloudflare.com" : "turn.example.test";
  const stunHost = provider === "Cloudflare" ? "stun.cloudflare.com" : "stun.example.test";
  const tlsRelay = `turns:${turnHost}:443?transport=tcp`;
  const primary = [`stun:${stunHost}:3478`, `turn:${turnHost}:3478?transport=udp`, tlsRelay];
  const iceServers = [{
    urls: [...primary, `stun:${stunHost}:443`, `turn:${turnHost}:3478?transport=tcp`, `turns:${turnHost}:5349?transport=tcp`,
      `turn:${turnHost}:443?transport=udp`, `turn:${turnHost}:80?transport=tcp`],
    username: "viewer",
    credential: "short-lived-test-credential",
  }, { urls: ["stun:extra.example.test:3478"] }];
  const configurations: RTCConfiguration[] = [];
  vi.stubGlobal("RTCPeerConnection", class extends Peer {
    constructor(config: RTCConfiguration) {
      super();
      configurations.push(config);
    }
  });
  const signaling = mirrorSignaling();
  installMirrorApi((input, init) => String(input).endsWith("/config")
    ? Promise.resolve(Response.json({ ice_servers: iceServers, ice_transport_policy: policy, turn_configured: true }))
    : signaling.respond(input, init));

  const { unmount } = renderHook(() => useVideoSession(scope, binding, 0));
  await advancePlaybackClock(0);
  const first = Peer.latest;
  if (!first) throw new Error("Expected an initial mirror peer");
  act(() => {
    first.connectionState = "failed";
    first.onconnectionstatechange?.();
  });
  await advancePlaybackClock(1_000);
  const second = Peer.latest;
  if (!second || second === first) throw new Error("Expected a replacement mirror peer");
  act(() => {
    second.connectionState = "failed";
    second.onconnectionstatechange?.();
  });
  await advancePlaybackClock(2_000);

  expect(first.closed).toBe(true);
  expect(second.closed).toBe(true);
  expect(configurations).toEqual([
    {
      iceServers: usePrimary ? [{ ...iceServers[0], urls: primary }, iceServers[1]] : iceServers,
      iceTransportPolicy: policy,
    },
    { iceServers: [{ ...iceServers[0], urls: [tlsRelay] }], iceTransportPolicy: "relay" },
    { iceServers, iceTransportPolicy: policy },
  ]);
  unmount();
});

it.each(["send", "close"] as const)("handles %s during partial ICE gathering with a usable relay candidate", async (action) => {
  vi.useFakeTimers();
  vi.stubGlobal("RTCPeerConnection", class extends Peer { iceGatheringState = "gathering"; });
  const signaling = mirrorSignaling();
  const fetch = vi.fn(signaling.respond);
  installMirrorApi(fetch);
  const { unmount } = renderHook(() => useVideoSession(scope, binding, 0));
  await advancePlaybackClock(0);
  const peer = Peer.latest;
  if (!peer) throw new Error("Mirror did not start gathering");
  peer.localDescription.sdp += "\r\na=candidate:1 1 udp 16777215 192.0.2.2 42000 typ relay\r\n";
  peer.dispatchEvent(new Event("icecandidate"));
  await advancePlaybackClock(999);
  expect(signaling.sessionNumber).toBe(0);

  if (action === "close") unmount();
  await advancePlaybackClock(1);
  expect(signaling.sessionNumber).toBe(action === "send" ? 1 : 0);
  if (action === "send") unmount();

  // The DELETE awaits startup and can run after the global fetch changes.
  const fallback = vi.fn(async () => new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", fallback);
  await advancePlaybackClock(0);
  expect(fallback).not.toHaveBeenCalled();
  expect(peer.closed).toBe(true);
  expect(fetch.mock.calls.filter(([, init]) => init?.method === "DELETE"))
    .toHaveLength(action === "send" ? 1 : 0);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["recovers", "closes", "expires"] as const)("holds the unsent mirror offer when ICE completes offline and the attempt %s", async (mode) => {
  vi.useFakeTimers();
  vi.stubGlobal("RTCPeerConnection", class extends Peer { iceGatheringState = "gathering"; });
  const signaling = mirrorSignaling();
  const fetch = vi.fn(signaling.respond);
  installMirrorApi(fetch);
  const { unmount } = renderHook(() => useVideoSession(scope, binding, 0, "auto", false));
  await advancePlaybackClock(0);
  const peer = Peer.latest;
  if (!peer) throw new Error("Mirror did not start gathering");
  act(() => {
    onlineManager.setOnline(false);
    peer.iceGatheringState = "complete";
    peer.dispatchEvent(new Event("icegatheringstatechange"));
  });
  await advancePlaybackClock(1);
  expect(signaling.sessionNumber).toBe(0);
  expect(peer.closed).toBe(false);

  if (mode === "closes") unmount();
  if (mode === "expires") await advancePlaybackClock(10_000);
  const latestSDP = peer.localDescription.sdp + "\r\na=candidate:2 1 udp 16777215 192.0.2.3 42001 typ relay\r\n";
  peer.localDescription.sdp = latestSDP;
  act(() => onlineManager.setOnline(true));
  await advancePlaybackClock(1);
  expect(signaling.sessionNumber).toBe(mode === "recovers" ? 1 : 0);
  expect(peer.closed).toBe(mode !== "recovers");
  const offers = fetch.mock.calls.filter(([, init]) => init?.method === "POST");
  if (mode === "recovers") {
    expect(offers).toHaveLength(1);
    expect(JSON.parse(String(offers[0]?.[1]?.body))).toMatchObject({ offer: { sdp: latestSDP } });
    expect(Peer.latest).toBe(peer);
  } else expect(offers).toHaveLength(0);
  if (mode !== "closes") unmount();
});

it("waits for connectivity before starting a mirror and keeps a playing peer on connectivity hints", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("RTCPeerConnection", Peer);
  vi.stubGlobal("MediaStream", class { getTracks() { return []; } });
  onlineManager.setOnline(false);
  const signaling = mirrorSignaling();
  const fetch = vi.fn(signaling.respond);
  installMirrorApi(fetch);
  const { result, unmount } = renderHook(() => useVideoSession(scope, binding, 0));

  await advancePlaybackClock(30_000);
  expect(fetch).not.toHaveBeenCalled();
  act(() => onlineManager.setOnline(true));
  await advancePlaybackClock(0);
  const peer = Peer.latest;
  if (!peer) throw new Error("Viewer was not negotiated after reconnect");
  act(() => {
    receiveVideoTrack(peer);
    peer.channels.get("mirror-metadata")?.onmessage?.({ data: metadata });
  });
  act(() => result.current.onFrame());
  expect(result.current.state).toBe("streaming");
  act(() => onlineManager.setOnline(false));
  act(() => onlineManager.setOnline(true));
  await advancePlaybackClock(0);
  expect(Peer.latest).toBe(peer);
  expect(peer.closed).toBe(false);
  expect(signaling.sessionNumber).toBe(1);
  unmount();
});

it.each(["recovers", "canceled", "denied", "wait exceeds deadline"] as const)(
  "keeps ICE config retries separate from viewer creation when startup is %s",
  async (scenario) => {
    vi.useFakeTimers();
    vi.stubGlobal("RTCPeerConnection", Peer);
    vi.stubGlobal("MediaStream", class { getTracks() { return []; } });
    const signaling = mirrorSignaling();
    const fetch = vi.fn(signaling.respond).mockResolvedValueOnce(new Response("{}", {
      status: scenario === "denied" ? 403 : 429,
      headers: { "Retry-After": scenario === "wait exceeds deadline" ? "25" : "5" },
    }));
    installMirrorApi(fetch);
    const { result, unmount } = renderHook(() => useVideoSession(scope, binding, 0));
    const configReads = () => fetch.mock.calls.filter(([url]) => String(url).endsWith("/mirror/config")).length;
    await advancePlaybackClock(0);
    expect(configReads()).toBe(1);
    expect(signaling.sessionNumber).toBe(0);
    if (scenario === "canceled") unmount();
    if (scenario !== "recovers") {
      await advancePlaybackClock(30_000);
      expect(configReads()).toBe(1);
      expect(signaling.sessionNumber).toBe(0);
      if (scenario !== "canceled") unmount();
      return;
    }
    await advancePlaybackClock(4_999);
    expect(configReads()).toBe(1);
    expect(signaling.sessionNumber).toBe(0);
    await advancePlaybackClock(1);
    expect(configReads()).toBe(2);
    expect(signaling.sessionNumber).toBe(1);
    const peer = Peer.latest;
    if (!peer) throw new Error("Viewer was not negotiated after the ICE read recovered");
    act(() => {
      receiveVideoTrack(peer);
      peer.channels.get("mirror-metadata")?.onmessage?.({ data: metadata });
      result.current.onFrame();
    });
    await advancePlaybackClock(0);
    act(() => result.current.onFrame());
    expect(result.current.state).toBe("streaming");
    unmount();
  },
);

it("suspends mirror replacement during a client outage and resumes once after reconnect", async () => {
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  vi.stubGlobal("RTCPeerConnection", Peer);
  vi.stubGlobal("MediaStream", class { getTracks() { return []; } });
  const signaling = mirrorSignaling();
  installMirrorApi(signaling.respond);
  const { result, unmount } = renderHook(() => useVideoSession(scope, binding, 0));
  await advancePlaybackClock(0);
  const peer = Peer.latest;
  if (!peer) throw new Error("Viewer was not negotiated");
  act(() => {
    peer.connectionState = "failed";
    peer.onconnectionstatechange?.();
  });
  await advancePlaybackClock(0);
  expect(result.current).toMatchObject({ state: "failed", reason: "transport", reconnecting: true });

  act(() => onlineManager.setOnline(false));
  await advancePlaybackClock(30_000);
  expect(signaling.sessionNumber).toBe(1);
  expect(result.current.retryAt).toBeNull();
  act(() => onlineManager.setOnline(true));
  await advancePlaybackClock(1_000);
  const replacement = Peer.latest;
  if (!replacement || replacement === peer) throw new Error("Viewer was not replaced");
  expect(result.current.retryAttempt).toBe(1);
  act(() => {
    receiveVideoTrack(replacement);
    replacement.channels.get("mirror-metadata")?.onmessage?.({ data: metadata });
  });
  act(() => result.current.onFrame());
  expect(result.current).toMatchObject({ state: "streaming", reconnecting: false });
  expect(signaling.sessionNumber).toBe(2);
  unmount();
});

it.each([
  { scenario: "unsupported", supported: false, ack: false, failure: undefined },
  { scenario: "quiet and responsive", supported: true, ack: true, failure: undefined },
  { scenario: "silently disconnected", supported: true, ack: false, failure: "transport" },
  { scenario: "silently revoked", supported: true, ack: false, failure: "viewer_revoked" },
] as const)("detects an idle metadata path when $scenario", async ({ supported, ack, failure }) => {
  vi.useFakeTimers();
  vi.stubGlobal("RTCPeerConnection", Peer);
  vi.stubGlobal("MediaStream", class { getTracks() { return []; } });
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const getStatus = vi.fn((_url: URL, _init: RequestInit | undefined, value: object) =>
    failure === "viewer_revoked" && getStatus.mock.calls.length > 1 ? new Response(null, { status: 403 }) : Response.json(value));
  const signaling = mirrorSignaling(getStatus);
  installMirrorApi(signaling.respond);
  const { result, unmount } = renderHook(() => useVideoSession(scope, binding, 0));
  await advancePlaybackClock(0);
  const peer = Peer.latest;
  const channel = peer?.channels.get("mirror-metadata");
  if (!peer || !channel) throw new Error("Viewer was not negotiated");
  act(() => {
    receiveVideoTrack(peer);
    channel.onmessage?.({ data: JSON.stringify({ ...metadataPacket, ...(supported && { playback_probe: true }) }) });
  });
  act(() => result.current.onFrame());
  peer.decodeFrames = false;
  peer.receiveFrames = false;
  peer.receivePackets = false;
  await advancePlaybackClock(8_000);
  expect(channel.sent).toEqual(supported ? ["mirror:playback-probe:1"] : []);
  expect(peer.closed).toBe(false);
  if (supported) act(() => channel.onmessage?.({ data: ack ? "mirror:playback-ack:1" : "mirror:playback-ack:2" }));
  await advancePlaybackClock(4_000);
  if (failure) {
    expect(peer.connectionState).toBe("connected");
    expect(peer.closed).toBe(true);
    expect(result.current).toMatchObject({ state: "failed", reason: failure });
    expect(result.current.reconnecting).toBe(failure === "transport");
    expect(getStatus).toHaveBeenCalledTimes(2);
    if (failure === "viewer_revoked") {
      act(() => onlineManager.setOnline(false));
      act(() => onlineManager.setOnline(true));
      await advancePlaybackClock(5_000);
      expect(signaling.sessionNumber).toBe(1);
      expect(result.current.reconnecting).toBe(false);
    }
  } else {
    await advancePlaybackClock(15_000);
    expect(peer.closed).toBe(false);
    expect(result.current.state).toBe("streaming");
    expect(channel.sent).toHaveLength(supported ? 1 : 0);
    expect(getStatus).toHaveBeenCalledOnce();
  }
  unmount();
});

it.each(["stalled presentation", "quiet source", "sustained stall"] as const)("continues playback recovery with an unresolved stats request and %s", async (playback) => {
  vi.useFakeTimers();
  vi.stubGlobal("RTCPeerConnection", Peer);
  vi.stubGlobal("MediaStream", class { getTracks() { return []; } });
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const signaling = mirrorSignaling();
  installMirrorApi(signaling.respond);
  const { result, unmount } = renderHook(() => useVideoSession(scope, binding, 0));
  await advancePlaybackClock(0);
  const peer = Peer.latest;
  const channel = peer?.channels.get("mirror-metadata");
  if (!peer || !channel) throw new Error("Viewer was not negotiated");
  const pendingStats = Promise.withResolvers<never>();
  const stats = vi.spyOn(peer, "getStats").mockReturnValue(pendingStats.promise);
  act(() => {
    receiveVideoTrack(peer);
    channel.onmessage?.({ data: JSON.stringify({ ...metadataPacket, playback_probe: true }) });
  });
  act(() => result.current.onFrame(true));
  if (playback !== "quiet source") {
    for (let sample = 1; sample <= 11; sample++) {
      act(() => channel.onmessage?.({ data: JSON.stringify({ ...metadataPacket, playback_probe: true, pts_nanos: 100 + sample }) }));
      await advancePlaybackClock(1_000);
      if (sample === 8 && playback === "stalled presentation") break;
      if (result.current.state === "failed") break;
    }
    expect(channel.sent).toContain("mirror:request-keyframe");
    expect(channel.sent).not.toContain("mirror:playback-probe:1");
    if (playback === "sustained stall") {
      expect(result.current).toMatchObject({ state: "failed", reason: "transport" });
      expect(peer.closed).toBe(true);
      expect(stats).toHaveBeenCalledTimes(1);
      unmount();
      return;
    }
    act(() => result.current.onFrame(true));
  } else {
    await advancePlaybackClock(8_000);
    expect(channel.sent).toEqual(["mirror:playback-probe:1"]);
    act(() => channel.onmessage?.({ data: "mirror:playback-ack:1" }));
  }
  await advancePlaybackClock(4_000);
  expect(result.current.state).toBe("streaming");
  expect(peer.closed).toBe(false);
  expect(stats).toHaveBeenCalledTimes(1);
  unmount();
});

it.each([
  { progress: "reply", response: "ready", expected: "streaming" },
  { progress: "decode", response: "ready", expected: "streaming" },
  { progress: "decode after send failure", response: "ready", expected: "streaming" },
  { progress: "decode after send failure", response: "revoked", expected: "viewer_revoked" },
  { progress: "hidden", response: "ready", expected: "transport" },
  { progress: "closed", response: "ready", expected: "transport" },
  { progress: "reply", response: "revoked", expected: "viewer_revoked" },
  { progress: "reply", response: "legacy replay", expected: "streaming" },
  { progress: "closed", response: "legacy replay", expected: "transport" },
  { progress: "disconnect", response: "ready", expected: "streaming" },
  { progress: "reconnect", response: "temporary failure", expected: "streaming" },
  { progress: "reconnect", response: "revoked", expected: "viewer_revoked" },
  { progress: "hard failure", response: "revoked", expected: "viewer_revoked" },
  { progress: "hard failure", response: "ready", expected: "transport" },
  { progress: "persistent disconnect", response: "ready", expected: "transport" },
] as const)("keeps recovery evidence from $progress separate from a $response status", async ({ progress, response, expected }) => {
  vi.useFakeTimers();
  vi.stubGlobal("RTCPeerConnection", Peer);
  vi.stubGlobal("MediaStream", class { getTracks() { return []; } });
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const verified = Promise.withResolvers<Response>();
  let receipt: object | undefined;
  const getStatus = vi.fn((_url: URL, _init: RequestInit | undefined, value: object) => {
    receipt = value;
    return getStatus.mock.calls.length > 1 ? verified.promise : Response.json(value);
  });
  const signaling = mirrorSignaling(getStatus);
  const fetch = vi.fn(signaling.respond);
  installMirrorApi(fetch);
  const { result, unmount } = renderHook(() => useVideoSession(scope, binding, 0));
  await advancePlaybackClock(0);
  const peer = Peer.latest;
  const channel = peer?.channels.get("mirror-metadata");
  if (!peer || !channel) throw new Error("Viewer was not negotiated");
  act(() => {
    receiveVideoTrack(peer);
    channel.onmessage?.({ data: JSON.stringify({ ...metadataPacket, playback_probe: true }) });
  });
  act(() => result.current.onFrame());
  peer.decodeFrames = false;
  peer.receiveFrames = false;
  peer.receivePackets = false;
  const failedSend = progress === "decode after send failure";
  if (failedSend) vi.spyOn(channel, "send").mockImplementationOnce(() => {
    throw new DOMException("Playback probe could not be queued", "OperationError");
  });
  await advancePlaybackClock(failedSend ? 8_000 : 12_000);
  expect(channel.sent).toEqual(failedSend ? [] : ["mirror:playback-probe:1"]);
  expect(getStatus).toHaveBeenCalledTimes(2);
  expect(peer.closed).toBe(false);

  const connection = (state: RTCPeerConnectionState) => {
    peer.connectionState = state;
    act(() => peer.onconnectionstatechange?.());
  };
  if (progress === "disconnect" || progress === "reconnect" || progress === "persistent disconnect") {
    connection("disconnected");
    if (progress === "reconnect") connection("connected");
    if (progress === "persistent disconnect") {
      await advancePlaybackClock(9_999);
      expect(peer.closed).toBe(false);
      await advancePlaybackClock(1);
      expect(peer.closed).toBe(true);
    }
  } else if (progress === "hard failure") {
    connection("failed");
    expect(peer.closed).toBe(false);
    expect(result.current.reconnecting).toBe(false);
  } else if (progress === "decode" || failedSend) {
    peer.decodeFrames = true;
    await advancePlaybackClock(1_000);
  } else if (progress === "hidden") {
    visibility.mockReturnValue("hidden");
    act(() => document.dispatchEvent(new Event("visibilitychange")));
  } else {
    if (progress === "closed") act(() => channel.onclose?.());
    act(() => channel.onmessage?.({ data: "mirror:playback-ack:1" }));
  }
  const playbackStatus = response === "legacy replay" ? Response.json({ error: "mirror session is no longer available" }, { status: 409 })
    : response === "temporary failure" ? new Response(null, { status: 503 })
    : response === "revoked" ? new Response(null, { status: 403 }) : Response.json(receipt);
  await act(async () => verified.resolve(playbackStatus));
  await advancePlaybackClock(0);
  if (expected === "streaming") {
    expect(result.current.state).toBe("streaming");
    expect(peer.closed).toBe(false);
    expect(fetch.mock.calls.filter(([, init]) => init?.method === "DELETE")).toHaveLength(0);
    if (progress === "disconnect") connection("connected");
    if (progress === "disconnect" || progress === "reconnect") {
      expect(channel.sent).toEqual(["mirror:playback-probe:1", "mirror:request-keyframe"]);
      await advancePlaybackClock(2_000);
      expect(getStatus).toHaveBeenCalledTimes(2);
      expect(result.current.reconnecting).toBe(false);
    }
  } else {
    expect(result.current).toMatchObject({ state: "failed", reason: expected, reconnecting: expected === "transport" });
    expect(peer.closed).toBe(true);
  }
  expect(getStatus).toHaveBeenCalledTimes(2);
  expect(signaling.sessionNumber).toBe(1);
  unmount();
});

it.each(["first frame", "playing", "playing with a new frame"] as const)("recovers %s on the same peer after a missed keyframe opportunity", async (phase) => {
  vi.useFakeTimers();
  vi.stubGlobal("RTCPeerConnection", Peer);
  vi.stubGlobal("MediaStream", class { getTracks() { return []; } });
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const signaling = mirrorSignaling();
  const fetch = vi.fn(signaling.respond);
  installMirrorApi(fetch);
  const { result, unmount } = renderHook(() => useVideoSession(scope, binding, 0));
  await advancePlaybackClock(0);
  const peer = Peer.latest;
  const channel = peer?.channels.get("mirror-metadata");
  if (!peer || !channel) throw new Error("Missing peer metadata channel");
  act(() => {
    receiveVideoTrack(peer);
    channel.onmessage?.({ data: metadata });
  });
  const playing = phase !== "first frame";
  if (playing) act(() => result.current.onFrame());

  peer.decodeFrames = false;
  if (playing) channel.bufferedAmount = 1;
  await advancePlaybackClock(4_000);
  expect(channel.sent).toEqual(playing ? [] : ["mirror:request-keyframe", "mirror:request-keyframe"]);
  expect(result.current.state).toBe(playing ? "streaming" : "decoding");

  channel.bufferedAmount = 0;
  if (playing) {
    if (phase === "playing with a new frame") act(() => result.current.onFrame(true));
    act(() => {
      channel.onbufferedamountlow?.();
      channel.onbufferedamountlow?.();
    });
    expect(channel.sent).toEqual(phase === "playing" ? ["mirror:request-keyframe"] : []);
  } else {
    await advancePlaybackClock(3_000);
    expect(channel.sent).toEqual([
      "mirror:request-keyframe",
      "mirror:request-keyframe",
      "mirror:request-keyframe",
    ]);
  }
  peer.decodeFrames = true;
  if (phase === "first frame") act(() => result.current.onFrame());
  if (phase === "playing with a new frame") {
    for (let second = 0; second < 12; second += 1) {
      act(() => result.current.onFrame(true));
      await advancePlaybackClock(1_000);
    }
    expect(channel.sent).toEqual([]);
  } else {
    await advancePlaybackClock(12_000);
  }
  expect(result.current.state).toBe("streaming");
  expect(Peer.latest).toBe(peer);
  expect(peer.closed).toBe(false);
  expect(signaling.sessionNumber).toBe(1);
  expect(fetch.mock.calls.filter(([, init]) => init?.method === "DELETE")).toHaveLength(0);
  unmount();
});

describe("mirror quality handoff", () => {
  it.each(["replacement frame", "slow replacement", "source removed", "active grant revoked"] as const)(
    "settles both viewers without interrupting an authorized playing peer prematurely (%s)",
    async (outcome) => {
      vi.useFakeTimers();
      vi.stubGlobal("RTCPeerConnection", Peer);
      vi.stubGlobal("MediaStream", class { getTracks() { return []; } });
      const signaling = mirrorSignaling();
      const fetch = vi.fn(signaling.respond);
      installMirrorApi(fetch);
      const { result, rerender, unmount } = renderHook(
        ({ profile, source }) => useMirrorQualityHandoff(scope, source, 0, profile),
        { initialProps: { profile: "smooth" as "smooth" | "clear", source: binding as typeof binding | null } },
      );
      await advancePlaybackClock(0);
      const active = Peer.latest;
      if (!active) throw new Error("Missing first mirror peer");
      act(() => {
        receiveVideoTrack(active);
        active.channels.get("mirror-metadata")?.onmessage?.({ data: metadata });
      });
      act(() => result.current.onFrame());
      const playing = result.current.stream;
      expect(playing).toBeTruthy();
      rerender({ profile: "clear", source: binding });
      await advancePlaybackClock(0);
      const replacement = Peer.latest;
      if (!replacement || replacement === active) throw new Error("Missing replacement mirror peer");
      act(() => {
        receiveVideoTrack(replacement);
        replacement.channels.get("mirror-metadata")?.onmessage?.({ data: metadata });
      });
      const candidate = result.current.layers.find((layer) => !layer.visible);
      expect(candidate?.stream).toBeTruthy();
      expect(result.current.stream).toBe(playing);
      expect(active.closed).toBe(false);
      expect(fetch.mock.calls.filter(([, init]) => init?.method === "DELETE")).toHaveLength(0);
      if (outcome === "replacement frame") {
        if (!candidate) throw new Error("Missing replacement video layer");
        act(() => candidate.onFrame());
        await advancePlaybackClock(0);
        expect(result.current.stream).toBe(candidate.stream);
        expect(result.current.layers).toMatchObject([{ slot: candidate.slot, visible: true, ready: true }]);
        expect(active.closed).toBe(true);
        expect(replacement.closed).toBe(false);
      } else if (outcome === "slow replacement") {
        await advancePlaybackClock(8_000);
        expect(result.current).toMatchObject({
          stream: playing,
          activeProfile: "smooth",
          pendingProfile: "clear",
          failedProfile: null,
          handoffSlow: true,
        });
        expect(active.closed).toBe(false);
        expect(replacement.closed).toBe(false);
        if (!candidate) throw new Error("Missing slow replacement video layer");
        act(() => candidate.onFrame());
        await advancePlaybackClock(0);
        expect(result.current).toMatchObject({
          stream: candidate.stream,
          firstFrameMs: 8_000,
          activeProfile: "clear",
          pendingProfile: null,
          failedProfile: null,
          handoffSlow: false,
        });
        expect(active.closed).toBe(true);
        expect(replacement.closed).toBe(false);
      } else if (outcome === "source removed") {
        rerender({ profile: "clear", source: null });
        await advancePlaybackClock(0);
        expect(result.current.layers).toEqual([]);
        expect(active.closed).toBe(true);
        expect(replacement.closed).toBe(true);
      } else {
        act(() => {
          active.channels.get("mirror-metadata")?.onmessage?.({
            data: JSON.stringify({ type: "mirror:error", reason: "viewer_revoked" }),
          });
        });
        await advancePlaybackClock(8_000);
        expect(result.current).toMatchObject({ state: "failed", reason: "viewer_revoked", layers: [] });
        expect(active.closed).toBe(true);
        expect(replacement.closed).toBe(true);
        act(() => candidate?.onFrame());
        expect(result.current.stream).toBeNull();
      }
      expect(signaling.sessionNumber).toBe(2);
      unmount();
      await advancePlaybackClock(0);
    },
  );

  it("retries only the timed-out candidate without restarting the playing viewer", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("RTCPeerConnection", Peer);
    vi.stubGlobal("MediaStream", class { getTracks() { return []; } });
    const signaling = mirrorSignaling();
    installMirrorApi(vi.fn(signaling.respond));
    const { result, rerender, unmount } = renderHook(
      ({ profile }) => useMirrorQualityHandoff(scope, binding, 0, profile),
      { initialProps: { profile: "smooth" as "smooth" | "clear" } },
    );
    await advancePlaybackClock(0);
    const active = Peer.latest;
    if (!active) throw new Error("Missing active mirror peer");
    act(() => {
      receiveVideoTrack(active);
      active.channels.get("mirror-metadata")?.onmessage?.({ data: metadata });
    });
    act(() => result.current.onFrame());
    const playing = result.current.stream;

    rerender({ profile: "clear" });
    await advancePlaybackClock(0);
    const failed = Peer.latest;
    if (!failed || failed === active) throw new Error("Missing candidate mirror peer");
    await advancePlaybackClock(15_000);
    expect(result.current).toMatchObject({
      state: "streaming",
      stream: playing,
      activeProfile: "smooth",
      pendingProfile: null,
      failedProfile: "clear",
      handoffSlow: false,
    });
    expect(active.closed).toBe(false);
    expect(failed.closed).toBe(true);
    expect(signaling.sessionNumber).toBe(2);

    act(() => result.current.retryHandoff());
    await advancePlaybackClock(0);
    const retried = Peer.latest;
    if (!retried || retried === active || retried === failed) throw new Error("Candidate was not retried");
    expect(signaling.sessionNumber).toBe(3);
    expect(result.current).toMatchObject({
      state: "streaming",
      stream: playing,
      activeProfile: "smooth",
      pendingProfile: "clear",
      failedProfile: null,
    });
    expect(active.closed).toBe(false);
    act(() => result.current.retryHandoff());
    await advancePlaybackClock(0);
    expect(signaling.sessionNumber).toBe(3);
    expect(Peer.latest).toBe(retried);

    act(() => {
      receiveVideoTrack(retried);
      retried.channels.get("mirror-metadata")?.onmessage?.({ data: metadata });
    });
    const candidate = result.current.layers.find((layer) => !layer.visible);
    if (!candidate) throw new Error("Missing retried candidate layer");
    act(() => candidate.onFrame());
    await advancePlaybackClock(0);
    expect(result.current).toMatchObject({ activeProfile: "clear", pendingProfile: null, stream: candidate.stream });
    expect(active.closed).toBe(true);
    expect(retried.closed).toBe(false);
    unmount();
    await advancePlaybackClock(0);
  });

  it("rejects stale candidate frames after rapid target changes and changing back", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("RTCPeerConnection", Peer);
    vi.stubGlobal("MediaStream", class { getTracks() { return []; } });
    const signaling = mirrorSignaling();
    installMirrorApi(vi.fn(signaling.respond));
    const { result, rerender, unmount } = renderHook(
      ({ profile }) => useMirrorQualityHandoff(scope, binding, 0, profile),
      { initialProps: { profile: "smooth" as "smooth" | "clear" | "saver" } },
    );
    await advancePlaybackClock(0);
    const active = Peer.latest;
    if (!active) throw new Error("Missing active mirror peer");
    act(() => {
      receiveVideoTrack(active);
      active.channels.get("mirror-metadata")?.onmessage?.({ data: metadata });
    });
    act(() => result.current.onFrame());
    const playing = result.current.stream;

    rerender({ profile: "clear" });
    await advancePlaybackClock(0);
    const clearPeer = Peer.latest;
    if (!clearPeer || clearPeer === active) throw new Error("Missing clear candidate");
    act(() => {
      receiveVideoTrack(clearPeer);
      clearPeer.channels.get("mirror-metadata")?.onmessage?.({ data: metadata });
    });
    const clearLayer = result.current.layers.find((layer) => !layer.visible);
    if (!clearLayer) throw new Error("Missing clear candidate layer");

    rerender({ profile: "saver" });
    await advancePlaybackClock(0);
    const saverPeer = Peer.latest;
    if (!saverPeer || saverPeer === clearPeer) throw new Error("Missing saver candidate");
    expect(clearPeer.closed).toBe(true);
    act(() => clearLayer.onFrame());
    await advancePlaybackClock(0);
    expect(result.current).toMatchObject({
      stream: playing,
      activeProfile: "smooth",
      pendingProfile: "saver",
      failedProfile: null,
    });

    act(() => {
      receiveVideoTrack(saverPeer);
      saverPeer.channels.get("mirror-metadata")?.onmessage?.({ data: metadata });
    });
    const saverLayer = result.current.layers.find((layer) => !layer.visible);
    if (!saverLayer) throw new Error("Missing saver candidate layer");
    rerender({ profile: "smooth" });
    await advancePlaybackClock(0);
    expect(saverPeer.closed).toBe(true);
    expect(signaling.sessionNumber).toBe(3);
    expect(result.current).toMatchObject({
      stream: playing,
      activeProfile: "smooth",
      pendingProfile: null,
      failedProfile: null,
      handoffSlow: false,
    });
    act(() => saverLayer.onFrame());
    await advancePlaybackClock(0);
    expect(result.current).toMatchObject({ stream: playing, activeProfile: "smooth" });
    expect(active.closed).toBe(false);
    unmount();
    await advancePlaybackClock(0);
  });

  it("rebinds both handoff and session identities when geometry revision changes", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("RTCPeerConnection", Peer);
    vi.stubGlobal("MediaStream", class { getTracks() { return []; } });
    const signaling = mirrorSignaling();
    installMirrorApi(vi.fn(signaling.respond));
    const initialSource = { ...binding, geometryRevision: 1 };
    const { result, rerender, unmount } = renderHook(
      ({ profile, source }) => useMirrorQualityHandoff(scope, source, 0, profile),
      { initialProps: { profile: "smooth" as "smooth" | "clear", source: initialSource } },
    );
    await advancePlaybackClock(0);
    const active = Peer.latest;
    if (!active) throw new Error("Missing active mirror peer");
    act(() => {
      receiveVideoTrack(active);
      active.channels.get("mirror-metadata")?.onmessage?.({ data: metadata });
    });
    act(() => result.current.onFrame());

    rerender({ profile: "clear", source: initialSource });
    await advancePlaybackClock(0);
    const candidatePeer = Peer.latest;
    if (!candidatePeer || candidatePeer === active) throw new Error("Missing candidate before geometry change");
    act(() => {
      receiveVideoTrack(candidatePeer);
      candidatePeer.channels.get("mirror-metadata")?.onmessage?.({ data: metadata });
    });
    const staleLayer = result.current.layers.find((layer) => !layer.visible);
    if (!staleLayer) throw new Error("Missing stale candidate layer");

    rerender({ profile: "clear", source: { ...binding, geometryRevision: 2 } });
    await advancePlaybackClock(0);
    const rebound = Peer.latest;
    if (!rebound || rebound === active || rebound === candidatePeer) throw new Error("Geometry did not rebind the viewer");
    expect(active.closed).toBe(true);
    expect(candidatePeer.closed).toBe(true);
    expect(signaling.sessionNumber).toBe(3);
    expect(result.current).toMatchObject({
      stream: null,
      activeProfile: "clear",
      pendingProfile: null,
      failedProfile: null,
      handoffSlow: false,
      layers: [],
    });
    act(() => staleLayer.onFrame());
    await advancePlaybackClock(0);
    expect(result.current).toMatchObject({ stream: null, activeProfile: "clear", layers: [] });

    act(() => {
      receiveVideoTrack(rebound);
      rebound.channels.get("mirror-metadata")?.onmessage?.({ data: JSON.stringify({ ...metadataPacket, geometry_revision: 2 }) });
    });
    act(() => result.current.onFrame());
    expect(result.current).toMatchObject({ state: "streaming", activeProfile: "clear" });
    unmount();
    await advancePlaybackClock(0);
  });
});

describe("mirror signaling answer", () => {
  it.each(["waited", "legacy", "unavailable", "throttled", "closed", "revoked", "canceled"] as const)(
    "handles the %s status response without losing the viewer lifecycle",
    async (scenario) => {
      vi.useFakeTimers();
      vi.stubGlobal("RTCPeerConnection", Peer);
      vi.stubGlobal("MediaStream", class { getTracks() { return []; } });
      const pending = Promise.withResolvers<Response>();
      const poll = vi.fn((url: URL, init: RequestInit | undefined, session: object) => {
        if (scenario === "legacy") {
          return new Response(JSON.stringify(poll.mock.calls.length === 1
            ? { ...session, state: "offered", answer: undefined }
            : session));
        }
        if (scenario === "unavailable" || scenario === "throttled") {
          return poll.mock.calls.length === 1
            ? new Response(null, { status: scenario === "throttled" ? 429 : 503, headers: { "Retry-After": "2" } })
            : new Response(JSON.stringify(session));
        }
        if (scenario === "closed") {
          return new Response(JSON.stringify({
            ...session, state: "closed", answer: undefined, viewer_grant: undefined,
          }));
        }
        if (scenario === "revoked") {
          return new Response(JSON.stringify({ reason: "viewer_revoked" }), { status: 403 });
        }
        if (url.searchParams.get("wait_for_answer") !== "1") {
          return new Response(JSON.stringify({ ...session, state: "offered", answer: undefined }));
        }
        init?.signal?.addEventListener("abort", () => pending.reject(init.signal?.reason), { once: true });
        return pending.promise;
      });
      const signaling = mirrorSignaling(poll);
      const fetch = vi.fn(signaling.respond);
      installMirrorApi(fetch);
      const { result, unmount } = renderHook(() => useVideoSession(scope, binding, 0));
      await advancePlaybackClock(0);
      const peer = Peer.latest;
      if (!peer) throw new Error("Peer was not created");

      if (scenario === "canceled") {
        const signal = poll.mock.calls[0]?.[1]?.signal;
        unmount();
        await advancePlaybackClock(1_000);
        expect(signal?.aborted).toBe(true);
        expect(poll).toHaveBeenCalledTimes(1);
        expect(peer.closed).toBe(true);
        expect(fetch.mock.calls.filter(([, init]) => init?.method === "DELETE")).toHaveLength(1);
        return;
      }
      if (scenario === "closed" || scenario === "revoked") {
        await advancePlaybackClock(2_000);
        expect(result.current).toMatchObject({ state: "failed", reason: "viewer_revoked", reconnecting: false });
        expect(signaling.sessionNumber).toBe(1);
        expect(peer.closed).toBe(true);
        unmount();
        return;
      }
      if (scenario === "legacy" || scenario === "unavailable" || scenario === "throttled") {
        await advancePlaybackClock(scenario === "legacy" ? 299 : 1_999);
        expect(poll).toHaveBeenCalledTimes(1);
        expect(peer.closed).toBe(false);
        await advancePlaybackClock(1);
        expect(poll).toHaveBeenCalledTimes(2);
        expect(poll.mock.calls[1]?.[0].pathname).toBe(poll.mock.calls[0]?.[0].pathname);
        expect(signaling.sessionNumber).toBe(1);
      } else {
        await advancePlaybackClock(2_000);
        expect(poll).toHaveBeenCalledTimes(1);
        const session = poll.mock.calls[0]?.[2];
        pending.resolve(new Response(JSON.stringify(session)));
        await advancePlaybackClock(0);
      }
      expect(poll.mock.calls[0]?.[0].searchParams.get("wait_for_answer")).toBe("1");
      act(() => {
        receiveVideoTrack(peer);
        peer.channels.get("mirror-metadata")?.onmessage?.({ data: metadata });
      });
      act(() => result.current.onFrame());
      expect(result.current.state).toBe("streaming");
      unmount();
    },
  );
});

it.each(["connected", "connects later", "frame before connected"] as const)("requests a startup keyframe on demand when the viewer is %s", async (state) => {
  vi.useFakeTimers();
  vi.stubGlobal("RTCPeerConnection", Peer);
  vi.stubGlobal("MediaStream", class { getTracks() { return []; } });
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const signaling = mirrorSignaling();
  installMirrorApi(signaling.respond);
  const { result, unmount } = renderHook(() => useVideoSession(scope, binding, 0));
  await advancePlaybackClock(0);
  const peer = Peer.latest;
  const channel = peer?.channels.get("mirror-metadata");
  if (!peer || !channel) throw new Error("Viewer did not negotiate a metadata channel");
  if (state !== "connected") peer.connectionState = "connecting";
  await advancePlaybackClock(249);
  expect(channel.sent).toEqual([]);
  await advancePlaybackClock(1);
  expect(channel.sent).toEqual(state === "connected" ? ["mirror:request-keyframe"] : []);
  if (state === "connects later") {
    peer.connectionState = "connected";
    act(() => peer.onconnectionstatechange?.());
  }
  act(() => { receiveVideoTrack(peer); channel.onmessage?.({ data: metadata }); });
  act(() => result.current.onFrame());
  if (state === "frame before connected") {
    peer.connectionState = "connected";
    act(() => peer.onconnectionstatechange?.());
  }
  expect(channel.sent).toEqual(state === "frame before connected" ? [] : ["mirror:request-keyframe"]);
  await advancePlaybackClock(10_000);
  expect(result.current.state).toBe("streaming");
  expect(signaling.sessionNumber).toBe(1);
  unmount();
});

it("bounds startup keyframe recovery before the existing first-frame timeout", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("RTCPeerConnection", Peer);
  vi.stubGlobal("MediaStream", class { getTracks() { return []; } });
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  installMirrorApi(vi.fn(mirrorSignaling().respond));
  const { result, unmount } = renderHook(() => useVideoSession(scope, binding, 0));
  await advancePlaybackClock(0);
  const peer = Peer.latest;
  const channel = peer?.channels.get("mirror-metadata");
  if (!peer || !channel) throw new Error("Viewer did not negotiate a metadata channel");
  act(() => {
    receiveVideoTrack(peer);
    channel.onmessage?.({ data: metadata });
  });
  await advancePlaybackClock(5_000);
  expect(channel.sent).toEqual([
    "mirror:request-keyframe",
    "mirror:request-keyframe",
    "mirror:request-keyframe",
  ]);
  await advancePlaybackClock(9_999);
  expect(result.current.state).toBe("decoding");
  expect(peer.closed).toBe(false);
  expect(channel.sent).toHaveLength(3);
  await advancePlaybackClock(1);
  expect(result.current).toMatchObject({ state: "failed", reason: "transport" });
  expect(peer.closed).toBe(true);
  expect(channel.sent).toHaveLength(3);
  unmount();
  await advancePlaybackClock(0);
});

it.each(["connecting", "backlogged"] as const)("coalesces startup recovery while the metadata channel is %s", async (block) => {
  vi.useFakeTimers();
  vi.stubGlobal("RTCPeerConnection", Peer);
  vi.stubGlobal("MediaStream", class { getTracks() { return []; } });
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  installMirrorApi(vi.fn(mirrorSignaling().respond));
  const { result, unmount } = renderHook(() => useVideoSession(scope, binding, 0));
  await advancePlaybackClock(0);
  const peer = Peer.latest;
  const channel = peer?.channels.get("mirror-metadata");
  if (!peer || !channel) throw new Error("Viewer did not negotiate a metadata channel");
  act(() => {
    receiveVideoTrack(peer);
    channel.onmessage?.({ data: metadata });
  });
  if (block === "connecting") channel.readyState = "connecting";
  else channel.bufferedAmount = 8;
  await advancePlaybackClock(5_000);
  expect(channel.sent).toEqual([]);

  channel.readyState = "open";
  channel.bufferedAmount = 0;
  act(() => {
    if (block === "connecting") channel.onopen?.();
    else channel.onbufferedamountlow?.();
    channel.onbufferedamountlow?.();
  });
  expect(channel.sent).toEqual(["mirror:request-keyframe"]);
  act(() => result.current.onFrame());
  await advancePlaybackClock(10_000);
  expect(result.current.state).toBe("streaming");
  expect(channel.sent).toEqual(["mirror:request-keyframe"]);
  unmount();
});

it("drops queued first-frame requests while the viewer is hidden", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("RTCPeerConnection", Peer);
  vi.stubGlobal("MediaStream", class { getTracks() { return []; } });
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  installMirrorApi(mirrorSignaling().respond);
  const { unmount } = renderHook(() => useVideoSession(scope, binding, 0));
  await advancePlaybackClock(0);
  const peer = Peer.latest;
  const channel = peer?.channels.get("mirror-metadata");
  if (!peer || !channel) throw new Error("Viewer did not negotiate a metadata channel");
  act(() => {
    receiveVideoTrack(peer);
    channel.onmessage?.({ data: metadata });
  });
  channel.bufferedAmount = 8;
  await advancePlaybackClock(250);
  act(() => {
    visibility.mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    channel.bufferedAmount = 0;
    channel.onbufferedamountlow?.();
  });
  await advancePlaybackClock(5_000);
  expect(channel.sent).toEqual([]);
  act(() => {
    visibility.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await advancePlaybackClock(250);
  expect(channel.sent).toEqual(["mirror:request-keyframe"]);
  unmount();
});

it("gives a background viewer the first-frame window after it becomes visible", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("RTCPeerConnection", Peer);
  vi.stubGlobal("MediaStream", class { getTracks() { return []; } });
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  const signaling = mirrorSignaling();
  installMirrorApi(signaling.respond);
  const { result, unmount } = renderHook(() => useVideoSession(scope, binding, 0));
  await advancePlaybackClock(0);
  const peer = Peer.latest;
  if (!peer) throw new Error("Viewer was not negotiated");
  act(() => {
    receiveVideoTrack(peer);
    peer.channels.get("mirror-metadata")?.onmessage?.({ data: metadata });
  });

  await advancePlaybackClock(20_000);
  expect(result.current.state).toBe("decoding");
  expect(signaling.sessionNumber).toBe(1);
  act(() => {
    visibility.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await advancePlaybackClock(14_999);
  expect(result.current.state).toBe("decoding");
  act(() => result.current.onFrame());
  await advancePlaybackClock(1);
  expect(result.current.state).toBe("streaming");
  expect(Peer.latest).toBe(peer);
  unmount();
});

it.each(["frames return", "still disconnected", "reconnected without a frame", "frames return before ICE state"] as const)(
  "resolves the first-frame deadline through a startup disconnect when %s",
  async (recovery) => {
    vi.useFakeTimers();
    vi.stubGlobal("RTCPeerConnection", Peer);
    vi.stubGlobal("MediaStream", class { getTracks() { return []; } });
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const signaling = mirrorSignaling();
    installMirrorApi(signaling.respond);
    const { result, unmount } = renderHook(() => useVideoSession(scope, binding, 0));
    await advancePlaybackClock(0);
    const peer = Peer.latest;
    if (!peer) throw new Error("Viewer was not negotiated");
    const channel = peer.channels.get("mirror-metadata");
    act(() => {
      receiveVideoTrack(peer);
      channel?.onmessage?.({ data: metadata });
    });
    await advancePlaybackClock(14_000);
    act(() => {
      peer.connectionState = "disconnected";
      peer.onconnectionstatechange?.();
    });
    await advancePlaybackClock(4_000);
    expect(result.current.state).toBe("decoding");
    expect(peer.closed).toBe(false);
    expect(signaling.sessionNumber).toBe(1);

    if (recovery === "frames return before ICE state") {
      for (let count = 0; count < 8; count++) {
        act(() => result.current.onFrame(true));
        await advancePlaybackClock(1_000);
      }
      expect(result.current.state).toBe("streaming");
      expect(peer.closed).toBe(false);
      expect(signaling.sessionNumber).toBe(1);
      await advancePlaybackClock(1_499);
      expect(peer.closed).toBe(false);
      await advancePlaybackClock(1);
      expect(result.current).toMatchObject({ state: "failed", reason: "transport" });
      expect(peer.closed).toBe(true);
    } else if (recovery === "still disconnected") {
      await advancePlaybackClock(6_000);
      expect(result.current).toMatchObject({ state: "failed", reason: "transport" });
      expect(peer.closed).toBe(true);
    } else {
      act(() => {
        peer.connectionState = "connected";
        peer.onconnectionstatechange?.();
      });
      expect(channel?.sent).toContain("mirror:request-keyframe");
      if (recovery === "frames return") {
        await advancePlaybackClock(1_000);
        act(() => result.current.onFrame());
        expect(result.current.state).toBe("streaming");
        expect(Peer.latest).toBe(peer);
      } else {
        await advancePlaybackClock(14_999);
        expect(result.current.state).toBe("decoding");
        await advancePlaybackClock(1);
        expect(result.current).toMatchObject({ state: "failed", reason: "transport" });
      }
    }
    unmount();
  },
);

describe("read-only mirror viewer", () => {
  it.each([
    { label: "decoding keeps the viewer open", playback: "active", failure: null },
    { label: "a quiet screen with byte-only traffic keeps the viewer open", playback: "quiet", failure: null },
    { label: "sustained source progress without received RTP replaces the viewer", playback: "no-media", failure: "transport" },
    { label: "sustained source progress with packets but no decoder input replaces the viewer", playback: "part-media", failure: "transport" },
    { label: "an idle source with no RTP keeps the viewer open", playback: "idle", failure: null },
    { label: "missing frame counters keep the viewer open", playback: "unknown", failure: null },
    { label: "decode progress during a brief stall keeps the viewer open", playback: "resumed", failure: null },
    { label: "decoding without compositor progress replaces the frozen viewer", playback: "presentation-stall", failure: "transport" },
    { label: "resumed presentation avoids replacing the viewer", playback: "presentation-restored", failure: null },
    { label: "a quiet screen without new presentations keeps the viewer open", playback: "presentation-quiet", failure: null },
    { label: "background playback keeps the viewer open", playback: "hidden", failure: null },
    { label: "sustained reception without decoding replaces the stalled viewer", playback: "stalled", failure: "transport" },
    { label: "a stuck keyframe queue still replaces a stalled viewer", playback: "buffered-stall", failure: "transport" },
    { label: "explicit revocation takes precedence over a playback stall", playback: "revoked", failure: "viewer_revoked" },
    { label: "a session with no presented frame times out", playback: "unpresented", failure: "transport" },
  ])("$label", async ({ playback, failure }) => {
    vi.useFakeTimers();
    vi.stubGlobal("RTCPeerConnection", Peer);
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const advance = (milliseconds: number) => act(async () => {
      await vi.advanceTimersByTimeAsync(milliseconds);
    });
    vi.stubGlobal(
      "MediaStream",
      class {
        getTracks() {
          return [];
        }
      },
    );
    const signaling = mirrorSignaling();
    const fetch = vi.fn(signaling.respond);
    installMirrorApi(fetch);
    const { result, unmount } = renderHook(() => useVideoSession(scope, binding, 0));
    await advance(0);
    const peer = Peer.latest;
    if (!peer) throw new Error("Peer was not created");
    act(() => receiveVideoTrack(peer));
    const channel = peer.channels.get("mirror-metadata");
    if (!channel) throw new Error("Metadata channel was not created");
    expect(peer.channels.has("mirror-input")).toBe(false);
    expect(peer.channels.has("mirror-control")).toBe(false);
    expect(result.current.stream).toBeNull();
    act(() => channel.onmessage?.({ data: metadata }));
    expect(result.current.state).toBe("decoding");
    if (playback === "unpresented") peer.decodeFrames = false;
    await advance(10_000);
    expect(result.current.state).toBe("decoding");
    expect(
      fetch.mock.calls.filter(([url]) => String(url).endsWith("/renew")),
    ).toHaveLength(1);
    expect(peer.transceivers).toEqual([{ kind: "video", direction: "recvonly" }]);
    if (playback !== "unpresented") act(() => result.current.onFrame(playback.startsWith("presentation-")));
    const startupSignals = channel.sent.length;
    const playbackSignals = () => channel.sent.slice(startupSignals);
    peer.receiveFrames = !["quiet", "no-media", "part-media", "idle", "presentation-quiet"].includes(playback);
    peer.receivePackets = playback !== "no-media" && playback !== "idle";
    peer.decodeFrames = ["active", "presentation-stall", "presentation-restored"].includes(playback);
    peer.reportReceivedFrames = playback !== "unknown";
    if (playback === "buffered-stall") channel.bufferedAmount = 1;
    if (playback === "resumed") {
      await advance(4_000);
      expect(playbackSignals()).toEqual(["mirror:request-keyframe"]);
      peer.decodeFrames = true;
      await advance(1_000);
      peer.decodeFrames = false;
    }
    if (playback === "hidden") {
      await advance(6_000);
      visibility.mockReturnValue("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
    }
    if (playback === "revoked") {
      await advance(6_000);
      act(() => channel.onmessage?.({ data: JSON.stringify({ type: "mirror:error", reason: "viewer_revoked" }) }));
    }
    if (playback === "presentation-stall" || playback === "presentation-restored") {
      await advance(5_000);
      expect(playbackSignals()).toEqual(["mirror:request-keyframe"]);
      expect(peer.closed).toBe(false);
      if (playback === "presentation-restored") {
        for (let sample = 0; sample < 5; sample++) {
          act(() => result.current.onFrame(true));
          await advance(1_000);
        }
        expect(playbackSignals()).toEqual(["mirror:request-keyframe"]);
      } else {
        await advance(5_000);
      }
    } else if (playback === "no-media" || playback === "part-media") {
      for (let index = 1; index <= 8; index++) {
        act(() => channel.onmessage?.({ data: JSON.stringify({
          ...metadataPacket, pts_nanos: 100 + index,
        }) }));
        await advance(1_000);
        if (index === 4) {
          expect(playbackSignals()).toEqual(["mirror:request-keyframe"]);
          expect(peer.closed).toBe(false);
        }
      }
    } else {
      await advance(playback === "resumed" ? 6_000 : 9_000);
    }
    if (["idle", "quiet", "unknown", "presentation-quiet", "buffered-stall"].includes(playback)) {
      expect(playbackSignals()).toEqual([]);
    }
    if (playback === "hidden") {
      visibility.mockReturnValue("visible");
      document.dispatchEvent(new Event("visibilitychange"));
      await advance(3_000);
    }
    if (!failure) {
      expect(result.current.state).toBe("streaming");
      expect(peer.closed).toBe(false);
      expect(fetch.mock.calls.filter(([, init]) => init?.method === "DELETE")).toHaveLength(0);
    } else {
      expect(result.current).toMatchObject({ state: "failed", reason: failure, statistics: null });
      expect(peer.closed).toBe(true);
      expect(fetch.mock.calls.filter(([, init]) => init?.method === "DELETE")).toHaveLength(1);
      if (failure === "transport") {
        expect(result.current.reconnecting).toBe(true);
        await advance(1_000);
        const replacement = Peer.latest;
        if (!replacement || replacement === peer) throw new Error("Viewer was not replaced");
        expect(signaling.sessionNumber).toBe(2);
        expect(result.current).toMatchObject({ reconnecting: true, retryAttempt: 1 });
        act(() => {
          receiveVideoTrack(replacement);
          replacement.channels.get("mirror-metadata")?.onmessage?.({ data: metadata });
        });
        act(() => result.current.onFrame());
        expect(result.current.state).toBe("streaming");
        expect(result.current.reconnecting).toBe(false);
      } else {
        expect(result.current.reconnecting).toBe(false);
        expect(signaling.sessionNumber).toBe(1);
      }
    }
    unmount();
    await advance(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

it.each([
  { label: "the viewer is still authorized", status: 200, reason: "transport" },
  { label: "the viewer was revoked", status: 403, reason: "viewer_revoked" },
  { label: "signaling is temporarily unavailable", status: 503, reason: "transport" },
])("checks an unexplained metadata channel close when $label", async ({ status, reason }) => {
  vi.useFakeTimers();
  vi.stubGlobal("RTCPeerConnection", Peer);
  vi.stubGlobal("MediaStream", class { getTracks() { return []; } });
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  const disconnectedStatus = Promise.withResolvers<Response>();
  const getStatus = vi.fn((url: URL, _init: RequestInit | undefined, session: object) =>
    url.pathname.endsWith("/session-1") && getStatus.mock.calls.length > 1
      ? disconnectedStatus.promise
      : Response.json(session),
  );
  const signaling = mirrorSignaling(getStatus);
  installMirrorApi(signaling.respond);
  const { result, unmount } = renderHook(() => useVideoSession(scope, binding, 0));
  await advancePlaybackClock(0);
  const peer = Peer.latest;
  const channel = peer?.channels.get("mirror-metadata");
  if (!peer || !channel) throw new Error("Viewer was not negotiated");
  act(() => {
    receiveVideoTrack(peer);
    channel.onmessage?.({ data: metadata });
  });
  act(() => result.current.onFrame());
  expect(result.current.state).toBe("streaming");

  act(() => {
    channel.onclose?.();
    channel.onclose?.();
    peer.connectionState = "failed";
    peer.onconnectionstatechange?.();
  });
  await advancePlaybackClock(0);
  expect(getStatus).toHaveBeenCalledTimes(2);
  expect(getStatus.mock.calls[1]?.[0].searchParams.get("wait_for_answer")).toBe("1");
  expect(getStatus.mock.calls[1]?.[0].searchParams.get("status_only")).toBe("1");
  expect(peer.closed).toBe(false);
  const boundSession = getStatus.mock.calls[0]?.[2];
  disconnectedStatus.resolve(status === 200
    ? Response.json(boundSession)
    : Response.json(status === 403 ? { reason: "viewer_revoked" } : {}, { status }));
  await advancePlaybackClock(0);
  expect(result.current).toMatchObject({ state: "failed", reason, reconnecting: reason === "transport" });
  expect(peer.closed).toBe(true);
  await advancePlaybackClock(1_000);
  expect(signaling.sessionNumber).toBe(reason === "transport" ? 2 : 1);
  unmount();
  await advancePlaybackClock(0);
});

describe("mirror grant renewal on an unstable network", () => {
  it.each(["extended", "credential capped"] as const)("handles a short viewer grant when renewal is %s", async (scenario) => {
    vi.useFakeTimers();
    vi.stubGlobal("RTCPeerConnection", Peer);
    vi.stubGlobal("MediaStream", class { getTracks() { return []; } });
    const initialExpiry = new Date(Date.now() + 6_000).toISOString();
    const signaling = mirrorSignaling(undefined, 6_000);
    const renew = vi.fn<typeof globalThis.fetch>(async (url, init) => {
      const response = await signaling.respond(url, init);
      return scenario === "extended" ? response : Response.json({ ...await response.json(), expires_at: initialExpiry });
    });
    installMirrorApi((url, init) => String(url).endsWith("/renew") ? renew(url, init) : signaling.respond(url, init));
    const { result, unmount } = renderHook(() => useVideoSession(scope, binding, 0));
    await advancePlaybackClock(0);
    const peer = Peer.latest;
    if (!peer) throw new Error("Viewer was not negotiated");
    act(() => {
      receiveVideoTrack(peer);
      peer.channels.get("mirror-metadata")?.onmessage?.({ data: metadata });
    });
    act(() => result.current.onFrame());

    await advancePlaybackClock(3_000);
    expect(renew).toHaveBeenCalledOnce();
    await advancePlaybackClock(2_999);
    expect(renew).toHaveBeenCalledOnce();
    expect(result.current.state).toBe("streaming");
    await advancePlaybackClock(1);
    if (scenario === "extended") {
      expect(result.current.state).toBe("streaming");
      expect(Peer.latest).toBe(peer);
    } else {
      expect(result.current.state).toBe("failed");
      expect(renew).toHaveBeenCalledOnce();
    }
    unmount();
  });

  it("reconnects when the old grant expires during its first renewal after coming online", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    vi.stubGlobal("RTCPeerConnection", Peer);
    vi.stubGlobal("MediaStream", class { getTracks() { return []; } });
    const signaling = mirrorSignaling();
    const pendingRenewal = Promise.withResolvers<Response>();
    const fetch = vi.fn<typeof globalThis.fetch>((url, init) => String(url).endsWith("/renew")
      ? pendingRenewal.promise : signaling.respond(url, init));
    installMirrorApi(fetch);
    const { result, unmount } = renderHook(() => useVideoSession(scope, binding, 0));
    await advancePlaybackClock(0);
    const peer = Peer.latest;
    if (!peer) throw new Error("Viewer was not negotiated");
    act(() => {
      receiveVideoTrack(peer);
      peer.channels.get("mirror-metadata")?.onmessage?.({ data: metadata });
    });
    act(() => result.current.onFrame());

    await advancePlaybackClock(9_000);
    act(() => onlineManager.setOnline(false));
    await advancePlaybackClock(20_000);
    act(() => onlineManager.setOnline(true));
    await advancePlaybackClock(0);
    expect(result.current.state).toBe("streaming");
    expect(fetch.mock.calls.filter(([url]) => String(url).endsWith("/renew"))).toHaveLength(1);
    await advancePlaybackClock(1_000);

    expect(result.current).toMatchObject({ state: "failed", reason: "transport", reconnecting: true });
    expect(peer.closed).toBe(true);
    await advancePlaybackClock(1_000);
    expect(signaling.sessionNumber).toBe(2);
    const replacement = Peer.latest;
    if (!replacement || replacement === peer) throw new Error("Viewer was not replaced");
    act(() => {
      receiveVideoTrack(replacement);
      replacement.channels.get("mirror-metadata")?.onmessage?.({ data: metadata });
    });
    act(() => result.current.onFrame());
    expect(result.current.state).toBe("streaming");
    unmount();
  });

  it.each(["before expiry", "after expiry"] as const)("resumes mirror connectivity %s without sending offline renewals", async (timing) => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    vi.stubGlobal("RTCPeerConnection", Peer);
    vi.stubGlobal("MediaStream", class { getTracks() { return []; } });
    const signaling = mirrorSignaling();
    const fetch = vi.fn(signaling.respond);
    installMirrorApi(fetch);
    const { result, unmount } = renderHook(() => useVideoSession(scope, binding, 0));
    await advancePlaybackClock(0);
    const peer = Peer.latest;
    if (!peer) throw new Error("Viewer was not negotiated");
    act(() => {
      receiveVideoTrack(peer);
      peer.channels.get("mirror-metadata")?.onmessage?.({ data: metadata });
    });
    act(() => result.current.onFrame());

    await advancePlaybackClock(9_000);
    act(() => onlineManager.setOnline(false));
    await advancePlaybackClock(timing === "before expiry" ? 10_000 : 22_000);
    const renewals = () => fetch.mock.calls.filter(([url]) => String(url).endsWith("/renew"));
    expect(renewals()).toHaveLength(0);
    expect(signaling.sessionNumber).toBe(1);

    if (timing === "before expiry") {
      expect(peer.closed).toBe(false);
      act(() => onlineManager.setOnline(true));
      await advancePlaybackClock(0);
      expect(renewals()).toHaveLength(1);
      await advancePlaybackClock(12_000);
      expect(Peer.latest).toBe(peer);
      expect(result.current.state).toBe("streaming");
    } else {
      expect(peer.closed).toBe(true);
      expect(result.current).toMatchObject({ state: "failed", reason: "transport" });
      act(() => onlineManager.setOnline(true));
      await advancePlaybackClock(1_000);
      expect(signaling.sessionNumber).toBe(2);
      expect(renewals()).toHaveLength(0);
    }
    unmount();
  });
  it.each(["recovers", "overloaded", "expires", "revoked", "replaced"] as const)(
    "keeps an authorized peer through a transient outage until it %s",
    async (scenario) => {
      vi.useFakeTimers();
      vi.stubGlobal("RTCPeerConnection", Peer);
      vi.stubGlobal("MediaStream", class { getTracks() { return []; } });
      const signaling = mirrorSignaling();
      let renewAttempts = 0;
      const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
        if (String(url).endsWith("/renew")) {
          renewAttempts++;
          if (renewAttempts === 1 && scenario === "overloaded") {
            return Response.json({}, { status: 503, headers: { "Retry-After": "2" } });
          }
          if (renewAttempts === 1 || scenario === "expires") throw new TypeError("Network interrupted");
          if (scenario === "revoked") {
            return Response.json({ reason: "viewer_revoked" }, { status: 403 });
          }
          if (scenario === "replaced" && renewAttempts === 2) {
            return Response.json({ reason: "transport" }, { status: 409 });
          }
        }
        return signaling.respond(url, init);
      });
      installMirrorApi(fetch);
      const { result, unmount } = renderHook(() => useVideoSession(scope, binding, 0));
      await advancePlaybackClock(0);
      const peer = Peer.latest;
      if (!peer) throw new Error("Peer was not created");
      act(() => {
        receiveVideoTrack(peer);
        peer.channels.get("mirror-metadata")?.onmessage?.({ data: metadata });
      });
      act(() => result.current.onFrame());

      await advancePlaybackClock(10_000);
      expect(renewAttempts).toBe(1);
      expect(result.current.state).toBe("streaming");
      expect(peer.closed).toBe(false);
      await advancePlaybackClock(1_000);
      if (scenario === "overloaded") {
        expect(renewAttempts).toBe(1);
        await advancePlaybackClock(1_000);
      }
      expect(renewAttempts).toBe(2);
      if (scenario === "recovers" || scenario === "overloaded") {
        await advancePlaybackClock(20_000);
        expect(Peer.latest).toBe(peer);
        expect(peer.closed).toBe(false);
        expect(result.current.state).toBe("streaming");
        expect(signaling.sessionNumber).toBe(1);
      } else if (scenario === "replaced") {
        expect(peer.closed).toBe(true);
        expect(result.current).toMatchObject({ state: "failed", reason: "transport", reconnecting: true });
        await advancePlaybackClock(3_000);
        expect(signaling.sessionNumber).toBe(2);
      } else if (scenario === "expires") {
        await advancePlaybackClock(18_999);
        expect(peer.closed).toBe(false);
        await advancePlaybackClock(1);
        expect(peer.closed).toBe(true);
        expect(result.current).toMatchObject({ state: "failed", reason: "transport", reconnecting: true });
      } else {
        expect(peer.closed).toBe(true);
        expect(result.current).toMatchObject({ state: "failed", reason: "viewer_revoked", reconnecting: false });
        await advancePlaybackClock(10_000);
        expect(renewAttempts).toBe(2);
        expect(signaling.sessionNumber).toBe(1);
      }
      unmount();
      await advancePlaybackClock(0);
    },
  );
});

it.each(["immediate", "drained", "opened", "new frame", "failed"] as const)("holds a disconnected peer through the recovery window (%s)", async (recovery) => {
  const recovers = recovery !== "failed";
  vi.useFakeTimers();
  vi.stubGlobal("RTCPeerConnection", Peer);
  vi.stubGlobal("MediaStream", class { getTracks() { return []; } });
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  const signaling = mirrorSignaling();
  installMirrorApi(signaling.respond);
  const { result, rerender, unmount } = renderHook(({ source }) => useVideoSession(scope, source, 0), {
    initialProps: { source: binding },
  });
  await advancePlaybackClock(0);
  const peer = Peer.latest;
  const channel = peer?.channels.get("mirror-metadata");
  if (!peer || !channel) throw new Error("Viewer was not created");
  act(() => {
    receiveVideoTrack(peer);
    channel.onmessage?.({ data: metadata });
  });
  act(() => result.current.onFrame());
  peer.connectionState = "disconnected";
  act(() => peer.onconnectionstatechange?.());
  await advancePlaybackClock(5_000);
  if (!recovers) {
    peer.connectionState = "connecting";
    act(() => peer.onconnectionstatechange?.());
  }
  await advancePlaybackClock(4_999);
  expect(peer.closed).toBe(false);
  expect(signaling.sessionNumber).toBe(1);

  if (recovers) {
    if (recovery === "opened") channel.readyState = "connecting";
    if (recovery === "drained" || recovery === "new frame") channel.bufferedAmount = 8;
    peer.connectionState = "connected";
    act(() => peer.onconnectionstatechange?.());
    if (recovery !== "immediate") {
      expect(channel.sent).toEqual([]);
      if (recovery === "new frame") act(() => result.current.onFrame(true));
      channel.readyState = "open";
      channel.bufferedAmount = 0;
      act(() => {
        if (recovery === "opened") channel.onopen?.();
        else channel.onbufferedamountlow?.();
        channel.onbufferedamountlow?.();
      });
    }
    await advancePlaybackClock(1_001);
    expect(result.current.state).toBe("streaming");
    expect(Peer.latest).toBe(peer);
    expect(peer.closed).toBe(false);
    expect(channel.sent).toEqual(recovery === "new frame" ? [] : ["mirror:request-keyframe"]);
  } else {
    await advancePlaybackClock(1);
    expect(result.current).toMatchObject({ state: "failed", reason: "transport" });
    expect(peer.closed).toBe(true);
    const retryAt = result.current.retryAt;
    rerender({ source: { ...binding } });
    expect(result.current).toMatchObject({ retryAt, retryAttempt: 1 });
    await advancePlaybackClock(1_000);
    expect(signaling.sessionNumber).toBe(2);
    expect(Peer.latest).not.toBe(peer);
  }
  unmount();
});
