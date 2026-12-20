// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Recording } from "./recorder";

const stopTrack = vi.fn();
const track = { enabled: true, stop: stopTrack };
const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
const getUserMedia = vi.fn();
class Recorder {
  static isTypeSupported() {
    return true;
  }
  state = "inactive";
  mimeType = "audio/webm";
  ondataavailable?: (event: { data: Blob }) => void;
  onstop?: () => void;
  start() {
    this.state = "recording";
  }
  pause() {
    this.state = "paused";
  }
  resume() {
    this.state = "recording";
  }
  stop() {
    this.state = "inactive";
    this.ondataavailable?.({ data: new Blob(["final audio"]) });
    this.onstop?.();
  }
}
beforeEach(() => {
  vi.useFakeTimers();
  stopTrack.mockClear();
  getUserMedia.mockResolvedValue(stream);
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
  vi.stubGlobal("MediaRecorder", Recorder);
  track.enabled = true;
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("releases a late microphone grant without starting a recording", async () => {
  const recording = new Recording(vi.fn(), vi.fn(), true);
  const grant = recording.start(null);
  recording.discard();
  await grant;
  expect(stopTrack).toHaveBeenCalledOnce();
});

it("pauses capture and excludes paused time from the runtime length cap even without a meter", async () => {
  const limit = vi.fn();
  const recording = new Recording(vi.fn(), limit, true);
  await recording.start("device");
  expect(getUserMedia).toHaveBeenCalledWith({
    audio: expect.objectContaining({ deviceId: { exact: "device" } }),
  });
  vi.advanceTimersByTime(1_000);
  recording.pause(true);
  expect(track.enabled).toBe(false);
  vi.advanceTimersByTime(120_000);
  expect(limit).not.toHaveBeenCalled();
  recording.pause(false);
  expect(track.enabled).toBe(true);
  vi.advanceTimersByTime(59_000);
  expect(limit).toHaveBeenCalledOnce();
  const clip = await recording.finish();
  expect(clip.durationMs).toBe(60_000);
  expect(clip.blob.size).toBe(11);
  expect(stopTrack).toHaveBeenCalledOnce();
});
