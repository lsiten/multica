// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import type { MirrorSourceBinding } from "@multica/core/types/vscreen";
import { TaskMirrorMedia } from "./task-mirror-media";
import { TaskMirrorPlayback } from "./task-mirror-playback";

const binding: MirrorSourceBinding = {
  resource: { backendIdentity: "https://fixture.invalid", workspaceId: "workspace", runtimeId: "runtime", uid: 501 },
  source: { kind: "physical", sourceId: "display:1" },
  nativeEpoch: "epoch", generation: "capture", primary: true,
};
const metadata = {
  type: "mirror:video-meta", geometry_revision: 1, pts_nanos: 100,
  source_binding: {
    resource: { backend_identity: "https://fixture.invalid", workspace_id: "workspace", runtime_id: "runtime", uid: 501 },
    source: { kind: "physical", source_id: "display:1" },
    native_epoch: "epoch", generation: "capture", primary: true,
  },
  quality: { width: 640, height: 360, fps: 10, bitrate: 1_000_000, max_level_idc: 31 },
};

function setup() {
  const viewer = new AbortController();
  const reject = vi.fn(() => viewer.abort());
  const media = new TaskMirrorMedia(binding, viewer.signal, reject);
  return { viewer, reject, media, track: { stop: vi.fn() }, show: vi.fn() };
}

afterEach(() => vi.useRealTimers());

it.each(["video", "metadata"])("waits for both inputs when %s arrives first and publishes once", (first) => {
  const { viewer, media, track, show, reject } = setup();
  if (first === "video") media.receive(track, show);
  else media.metadata(metadata);
  expect(show).not.toHaveBeenCalled();
  if (first === "video") media.metadata(metadata);
  else media.receive(track, show);
  expect(show).toHaveBeenCalledOnce();
  media.receive(track, show);
  const extra = { stop: vi.fn() };
  media.receive(extra, show);
  expect(extra.stop).toHaveBeenCalledOnce();
  expect(media.metadata({ ...metadata, geometry_revision: 2 })?.geometryRevision).toBe(2);
  expect(show).toHaveBeenCalledOnce();
  expect(reject).not.toHaveBeenCalled();
  expect(track.stop).not.toHaveBeenCalled();
  viewer.abort();
  expect(track.stop).toHaveBeenCalledOnce();
});

it.each([false, true])("rejects a different capture generation after publication=%s", (published) => {
  const { media, track, show, reject } = setup();
  media.receive(track, show);
  if (published) media.metadata(metadata);
  expect(media.metadata({ ...metadata, source_binding: { ...metadata.source_binding, generation: "old" } })).toBeNull();
  expect(reject).toHaveBeenCalledOnce();
  expect(track.stop).toHaveBeenCalledOnce();
  media.metadata(metadata);
  expect(show).toHaveBeenCalledTimes(published ? 1 : 0);
});

it.each([
  { name: "a different display", patch: { source: { kind: "physical", source_id: "display:2" } } },
  { name: "a previous host process", patch: { native_epoch: "old" } },
  { name: "another login", patch: { resource: { ...metadata.source_binding.resource, uid: 502 } } },
  { name: "a different backend", patch: { resource: { ...metadata.source_binding.resource, backend_identity: "https://other.invalid" } } },
])("rejects metadata from $name before receiving the track", ({ patch }) => {
  const { media, track, show, reject } = setup();
  expect(media.metadata({ ...metadata, source_binding: { ...metadata.source_binding, ...patch } })).toBeNull();
  media.receive(track, show);
  expect(reject).toHaveBeenCalledOnce();
  expect(track.stop).toHaveBeenCalledOnce();
  expect(show).not.toHaveBeenCalled();
});

type TrackListener = (event: { track: { stop(): void } }) => void;
function remoteStream() {
  return {
    addEventListener: vi.fn<(type: "removetrack", listener: TrackListener) => void>(),
    removeEventListener: vi.fn<(type: "removetrack", listener: TrackListener) => void>(),
  };
}

it.each([false, true])("closes only the active track on remote removal after publication=%s", (published) => {
  const { media, track, show, reject } = setup();
  const stream = remoteStream();
  media.receive(track, show, stream);
  media.receive(track, show, stream);
  if (published) media.metadata(metadata);
  expect(stream.addEventListener).toHaveBeenCalledExactlyOnceWith("removetrack", expect.any(Function));
  const removed = stream.addEventListener.mock.calls[0]![1];
  removed({ track: { stop: vi.fn() } });
  expect(reject).not.toHaveBeenCalled();
  removed({ track });
  expect(reject).toHaveBeenCalledOnce();
  expect(track.stop).toHaveBeenCalledOnce();
  expect(stream.removeEventListener).toHaveBeenCalledExactlyOnceWith("removetrack", removed);
  removed({ track });
  expect(media.metadata(metadata)).toBeNull();
  expect(reject).toHaveBeenCalledOnce();
  expect(show).toHaveBeenCalledTimes(published ? 1 : 0);
});

it("discards a delayed remote removal from a previous viewer on the same display", () => {
  const old = setup();
  const stream = remoteStream();
  old.media.receive(old.track, old.show, stream);
  old.media.metadata(metadata);
  const removed = stream.addEventListener.mock.calls[0]![1];
  old.viewer.abort();
  expect(stream.removeEventListener).toHaveBeenCalledExactlyOnceWith("removetrack", removed);
  const next = setup();
  next.media.receive(next.track, next.show, stream);
  next.media.metadata(metadata);
  removed({ track: old.track });
  expect(old.reject).not.toHaveBeenCalled();
  expect(next.reject).not.toHaveBeenCalled();
  expect(next.track.stop).not.toHaveBeenCalled();
  expect(next.show).toHaveBeenCalledOnce();
  next.viewer.abort();
  expect(stream.removeEventListener).toHaveBeenCalledTimes(2);
});

it("never publishes a streamless track that ended while metadata was pending", () => {
  const { media, track, show, reject } = setup();
  const waiting = { ...track, readyState: "live" };
  media.receive(waiting, show);
  waiting.readyState = "ended";
  media.metadata(metadata);
  expect(reject).toHaveBeenCalledOnce();
  expect(show).not.toHaveBeenCalled();
});

it("releases a waiting track on timeout and ignores late metadata and tracks after a source change", () => {
  vi.useFakeTimers();
  const old = setup();
  const current = setup();
  const playback = new TaskMirrorPlayback({ transportFailed: () => old.viewer.abort(), requestKeyframe: vi.fn() });
  playback.answerApplied();
  old.media.receive(old.track, old.show);
  current.media.receive(current.track, current.show);
  current.media.metadata(metadata);
  vi.advanceTimersByTime(22_000);
  expect(old.track.stop).toHaveBeenCalledOnce();
  expect(old.media.metadata(metadata)).toBeNull();
  const late = { stop: vi.fn() };
  old.media.receive(late, old.show);
  expect(late.stop).toHaveBeenCalledOnce();
  expect(old.show).not.toHaveBeenCalled();
  expect(current.show).toHaveBeenCalledOnce();
  expect(current.track.stop).not.toHaveBeenCalled();
  current.viewer.abort();
  expect(vi.getTimerCount()).toBe(0);
});
