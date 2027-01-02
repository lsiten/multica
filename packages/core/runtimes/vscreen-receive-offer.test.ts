// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { prepareVscreenReceiveOffer } from "./vscreen-receive-offer.mjs";
const sdp = ["v=0", "a=ice-ufrag:untouched", "a=ice-pwd:untouched-password", "m=audio 9 UDP/TLS/RTP/SAVPF 111", "a=sendrecv", "a=rtpmap:111 opus/48000/2", "m=video 9 UDP/TLS/RTP/SAVPF 96 97", "a=recvonly", "a=rtpmap:96 H264/90000", "a=fmtp:96 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f", "a=rtpmap:97 rtx/90000", "a=fmtp:97 apt=96", "a=candidate:unchanged", ""].join("\r\n");
const offer = { type: "offer" as const, sdp };
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
it("queries the bounded WebRTC target and changes only one receive fmtp parameter", async () => {
  const decodingInfo = vi.fn().mockResolvedValue({ supported: true, smooth: true, powerEfficient: false });
  const result = await prepareVscreenReceiveOffer(offer, { decodingInfo });
  expect(decodingInfo).toHaveBeenCalledExactlyOnceWith({ type: "webrtc", video: { contentType: "video/H264;level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e028", width: 1600, height: 900, bitrate: 20000000, framerate: 30 } });
  expect(result.sdp).toBe(sdp.replace("profile-level-id=42e01f", "profile-level-id=42e01f;max-recv-level=e028"));
  expect(offer.sdp).toBe(sdp);
});
it.each(["42c01f", "42e020"])("preserves CB profile and original level %s", async (profile) => {
  const input = { ...offer, sdp: sdp.replace("42e01f", profile) };
  const output = await prepareVscreenReceiveOffer(input, { decodingInfo: async () => ({ supported: true, smooth: true }) });
  expect(output.sdp).toContain(`profile-level-id=${profile};max-recv-level=${profile.slice(2, 4)}28`);
});
it.each(["sendrecv", "sendonly", "inactive", "missing-direction", "duplicate-direction", "high-profile", "unknown-level", "already-level4", "packetization0", "no-asymmetry", "duplicate-profile", "max-recv", "max-fs", "rejected-track"])("does not query or rewrite ineligible %s", async (mode) => {
  let input = sdp;
  if (["sendrecv", "sendonly", "inactive"].includes(mode)) input = input.replace("a=recvonly", `a=${mode}`);
  if (mode === "missing-direction") input = input.replace("a=recvonly\r\n", "");
  if (mode === "duplicate-direction") input = input.replace("a=recvonly", "a=recvonly\r\na=recvonly");
  if (mode === "high-profile") input = input.replace("42e01f", "64001f");
  if (mode === "unknown-level") input = input.replace("42e01f", "42e027");
  if (mode === "already-level4") input = input.replace("42e01f", "42e028");
  if (mode === "packetization0") input = input.replace("packetization-mode=1", "packetization-mode=0");
  if (mode === "no-asymmetry") input = input.replace("level-asymmetry-allowed=1", "level-asymmetry-allowed=0");
  if (mode === "duplicate-profile") input = input.replace("42e01f", "42e01f;profile-level-id=42e01f");
  if (mode === "max-recv") input = input.replace("42e01f", "42e01f;max-recv-level=e020");
  if (mode === "max-fs") input = input.replace("42e01f", "42e01f;max-fs=3600");
  if (mode === "rejected-track") input = input.replace("m=video 9", "m=video 0");
  const candidate = { ...offer, sdp: input }, decodingInfo = vi.fn();
  expect(await prepareVscreenReceiveOffer(candidate, { decodingInfo })).toBe(candidate);
  expect(decodingInfo).not.toHaveBeenCalled();
});
it.each(["absent", "unsupported", "not-smooth", "error", "timeout"])("retains the original offer on %s", async (mode) => {
  vi.stubGlobal("navigator", {});
  vi.useFakeTimers();
  const query = vi.fn(async () => { if (mode === "error") throw new Error("unavailable"); if (mode === "timeout") return new Promise<{ supported: boolean; smooth: boolean }>(() => {}); return { supported: mode !== "unsupported", smooth: mode !== "not-smooth" }; });
  const pending = prepareVscreenReceiveOffer(offer, mode === "absent" ? {} : { decodingInfo: query, timeoutMs: 20 });
  await vi.advanceTimersByTimeAsync(20);
  expect(await pending).toBe(offer);
  expect(vi.getTimerCount()).toBe(0);
});
it("fences cancellation and ignores a later successful query", async () => {
  const controller = new AbortController();
  let resolve!: (result: { supported: boolean; smooth: boolean }) => void;
  const pending = prepareVscreenReceiveOffer(offer, { signal: controller.signal, decodingInfo: () => new Promise((done) => { resolve = done; }) });
  const rejected = expect(pending).rejects.toMatchObject({ name: "AbortError" });
  controller.abort(); await rejected;
  resolve({ supported: true, smooth: true });
  await expect(prepareVscreenReceiveOffer(offer, { signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
});
it("does not declare more than the sender target or upgrade sufficient 720p", async () => {
  const decodingInfo = vi.fn();
  for (const target of [{ width: 1920, height: 1080, bitrate: 20000000, framerate: 30 }, { width: 1280, height: 720, bitrate: 20000000, framerate: 30 }]) expect(await prepareVscreenReceiveOffer(offer, { decodingInfo, target })).toBe(offer);
  expect(decodingInfo).not.toHaveBeenCalled();
});
it("can be serialized and run with no imported closure", async () => {
  const serialized = Function(`return (${prepareVscreenReceiveOffer.toString()})`)() as typeof prepareVscreenReceiveOffer;
  const result = await serialized(offer, { decodingInfo: async () => ({ supported: true, smooth: true }) });
  expect(result.sdp).toContain("max-recv-level=e028");
});

it("preferText probes H264 CB level 5.0 at 2560x1440@20 20Mbps and adds matching max-recv-level", async () => {
  const decodingInfo = vi.fn().mockResolvedValue({ supported: true, smooth: true });
  const result = await prepareVscreenReceiveOffer(offer, { preferText: true, decodingInfo });
  expect(decodingInfo).toHaveBeenCalledExactlyOnceWith({
    type: "webrtc",
    video: {
      contentType: "video/H264;level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e032",
      width: 2560, height: 1440, bitrate: 20000000, framerate: 20,
    },
  });
  expect(result.sdp).toBe(sdp.replace("profile-level-id=42e01f", "profile-level-id=42e01f;max-recv-level=e032"));
  expect(result.sdp).not.toContain("max-recv-level=e028");
  expect(offer.sdp).toBe(sdp);
});
it("preferText preserves 42c0 profile prefix for level 5.0", async () => {
  const input = { ...offer, sdp: sdp.replace("42e01f", "42c01f") };
  const decodingInfo = vi.fn().mockResolvedValue({ supported: true, smooth: true });
  const result = await prepareVscreenReceiveOffer(input, { preferText: true, decodingInfo });
  expect(decodingInfo.mock.calls[0]?.[0].video.contentType).toContain("profile-level-id=42c032");
  expect(result.sdp).toContain("profile-level-id=42c01f;max-recv-level=c032");
});
it.each([false, undefined])("preferText=%s keeps normal level 4.0 behavior without level 5.0 probing", async (preferText) => {
  const decodingInfo = vi.fn().mockResolvedValue({ supported: true, smooth: true });
  const result = await prepareVscreenReceiveOffer(offer, { preferText, decodingInfo });
  expect(decodingInfo).toHaveBeenCalledExactlyOnceWith({
    type: "webrtc",
    video: {
      contentType: "video/H264;level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e028",
      width: 1600, height: 900, bitrate: 20000000, framerate: 30,
    },
  });
  expect(result.sdp).toContain("max-recv-level=e028");
  expect(result.sdp).not.toContain("e032");
});
it("preferText does not use level 4.0 support to prove level 5.0 and falls back when 5.0 is not smooth", async () => {
  const decodingInfo = vi.fn(async (config: { video: { contentType: string } }) => {
    if (config.video.contentType.includes("42e032")) return { supported: true, smooth: false };
    return { supported: true, smooth: true };
  });
  const result = await prepareVscreenReceiveOffer(offer, { preferText: true, decodingInfo });
  expect(decodingInfo).toHaveBeenNthCalledWith(1, expect.objectContaining({
    video: expect.objectContaining({ contentType: expect.stringContaining("profile-level-id=42e032"), width: 2560, height: 1440, framerate: 20 }),
  }));
  expect(decodingInfo).toHaveBeenNthCalledWith(2, expect.objectContaining({
    video: expect.objectContaining({ contentType: expect.stringContaining("profile-level-id=42e028"), width: 1600, height: 900, framerate: 30 }),
  }));
  expect(result.sdp).toContain("profile-level-id=42e01f;max-recv-level=e028");
  expect(result.sdp).not.toContain("e032");
});
it.each(["unsupported", "error"])("preferText falls back to 1600x900 level 4.0 when level 5.0 is %s", async (mode) => {
  const decodingInfo = vi.fn(async (config: { video: { contentType: string } }) => {
    if (config.video.contentType.includes("32") && !config.video.contentType.includes("28")) {
      if (mode === "error") throw new Error("level 5 unsupported");
      return { supported: false, smooth: false };
    }
    return { supported: true, smooth: true };
  });
  const result = await prepareVscreenReceiveOffer(offer, { preferText: true, decodingInfo });
  expect(result.sdp).toContain("max-recv-level=e028");
  expect(result.sdp).not.toContain("max-recv-level=e032");
});
it("preferText retains the original offer when both levels are unsupported or level 4.0 errors", async () => {
  const bothUnsupported = vi.fn().mockResolvedValue({ supported: false, smooth: true });
  expect(await prepareVscreenReceiveOffer(offer, { preferText: true, decodingInfo: bothUnsupported })).toBe(offer);
  expect(bothUnsupported).toHaveBeenCalledTimes(2);
  const fallbackError = vi.fn(async (config: { video: { contentType: string } }) => {
    if (config.video.contentType.includes("42e032")) return { supported: false, smooth: false };
    throw new Error("unavailable");
  });
  expect(await prepareVscreenReceiveOffer(offer, { preferText: true, decodingInfo: fallbackError })).toBe(offer);
});
it("preferText returns the original offer without leaked timers on level 5.0 timeout", async () => {
  vi.useFakeTimers();
  const query = vi.fn(() => new Promise<{ supported: boolean; smooth: boolean }>(() => {}));
  const pending = prepareVscreenReceiveOffer(offer, { preferText: true, decodingInfo: query, timeoutMs: 20 });
  await vi.advanceTimersByTimeAsync(20);
  expect(await pending).toBe(offer);
  expect(query).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});
it("preferText aborts cleanly during level 5.0 or fallback probes and in SSR without mediaCapabilities", async () => {
  vi.stubGlobal("navigator", {});
  expect(await prepareVscreenReceiveOffer(offer, { preferText: true })).toBe(offer);
  for (const hangOn of ["32", "28"]) {
    const controller = new AbortController();
    const query = vi.fn((config: { video: { contentType: string } }) => {
      if (config.video.contentType.includes(`profile-level-id=42e${hangOn}`)) {
        return new Promise<{ supported: boolean; smooth: boolean }>(() => {});
      }
      return Promise.resolve({ supported: false, smooth: false });
    });
    const pending = prepareVscreenReceiveOffer(offer, { preferText: true, signal: controller.signal, decodingInfo: query });
    const rejected = expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await Promise.resolve();
    controller.abort();
    await rejected;
  }
});
it("preferText keeps strict SDP eligibility and skips already level-5 or max-* offers without querying", async () => {
  const decodingInfo = vi.fn();
  for (const bad of [
    sdp.replace("42e01f", "64001f"),
    sdp.replace("42e01f", "42e028"),
    sdp.replace("42e01f", "42e032"),
    sdp.replace("42e01f", "42e01f;max-recv-level=e028"),
    sdp.replace("42e01f", "42e01f;max-fs=3600"),
    sdp.replace("a=recvonly", "a=sendrecv"),
    sdp.replace("packetization-mode=1", "packetization-mode=0"),
  ]) {
    const candidate = { ...offer, sdp: bad };
    expect(await prepareVscreenReceiveOffer(candidate, { preferText: true, decodingInfo })).toBe(candidate);
  }
  expect(decodingInfo).not.toHaveBeenCalled();
});
it("preferText can be serialized and run with no imported closure", async () => {
  const serialized = Function(`return (${prepareVscreenReceiveOffer.toString()})`)() as typeof prepareVscreenReceiveOffer;
  const result = await serialized(offer, { preferText: true, decodingInfo: async () => ({ supported: true, smooth: true }) });
  expect(result.sdp).toContain("max-recv-level=e032");
});
