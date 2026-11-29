// @vitest-environment node
import { createHash, webcrypto } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiClient, setApiInstance } from "@multica/core/api";
import { onlineManager } from "@tanstack/react-query";
import { receiveWorkspaceDownload, saveWorkspaceDownload } from "./workspace-download";

const auth = vi.hoisted(() => ({ user: { id: "account" } }));
vi.mock("@multica/core/auth", () => ({ useAuthStore: { getState: () => auth } }));

class Channel extends EventTarget {
  binaryType = "blob";
  bufferedAmount = 0;
  send = vi.fn((frame: Uint8Array | ArrayBuffer) => { this.bufferedAmount += frame.byteLength; });

  drain() {
    this.bufferedAmount = 0;
    this.dispatchEvent(new Event("bufferedamountlow"));
  }

  emit(data: Uint8Array<ArrayBuffer> | string) {
    this.dispatchEvent(new MessageEvent("message", { data: typeof data === "string" ? data : data.buffer }));
  }
}

class Peer extends EventTarget {
  static peers: Peer[] = [];
  channel = new Channel();
  connectionState = "new";
  onconnectionstatechange: (() => void) | undefined;
  iceGatheringState = "new";
  localDescription: RTCSessionDescriptionInit | undefined;
  createDataChannel = vi.fn(() => this.channel);
  setRemoteDescription = vi.fn(async () => undefined);
  createAnswer = async (): Promise<RTCSessionDescriptionInit> => ({ type: "answer", sdp: "answer without candidates" });
  setLocalDescription = vi.fn(async (answer: RTCSessionDescriptionInit) => { this.localDescription = answer; });
  close = vi.fn();

  constructor(readonly configuration: RTCConfiguration) {
    super();
    Peer.peers.push(this);
  }

  gather() {
    this.localDescription = { type: "answer", sdp: "answer with candidates" };
    this.iceGatheringState = "complete";
    this.dispatchEvent(new Event("icegatheringstatechange"));
  }
}

const bytes = Uint8Array.of(0, 255, 128, 1);
const digest = createHash("sha256").update(bytes).digest();
const source = { task_id: "task", runtime_id: "runtime", file_id: "file" };
const signalingPath = "https://api.example.test/api/local-reviews/workspace-downloads";

function finish(size = bytes.length, checksum = digest) {
  const frame = new Uint8Array(41);
  frame[0] = 2;
  new DataView(frame.buffer).setBigUint64(1, BigInt(size));
  frame.set(checksum, 9);
  return frame;
}

function stubSignaling({
  size = bytes.length, checksum = digest, renewStatus, windowed, contentRevision, resume,
}: { size?: number; checksum?: Buffer; renewStatus?: number | number[]; windowed?: boolean; contentRevision?: string; resume?: { offset: number; suffix_sha256: string } } = {}) {
  const offer = {
    session_id: "session",
    sdp: { type: "offer", sdp: "offer SDP" },
    size, sha256: checksum.toString("hex"), windowed, expires_at: new Date(Date.now() + 30_000).toISOString(),
    content_revision: contentRevision,
    resumable: resume ? true : undefined,
    lease_expires_at: renewStatus === undefined ? undefined : new Date(Date.now() + 60_000).toISOString(),
    ice: { ice_servers: [], turn_configured: true, ice_transport_policy: "relay" },
  };
  const actions: unknown[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    const input = JSON.parse(String(init.body));
    expect(url).toBe(input.action === "offer" ? `${signalingPath}?lease=1&windowed=1` : signalingPath);
    actions.push(input);
    if (input.action === "offer") return Response.json(input.resume ? { ...offer, session_id: "resumed-session", resume } : offer);
    if (input.action !== "renew") return new Response(null, { status: 204 });
    return new Response(null, { status: typeof renewStatus === "number" ? renewStatus : renewStatus?.shift() ?? 204 });
  }));
  return actions;
}

async function answerPeer(actions: unknown[]) {
  const peer = await vi.waitFor(() => {
    const peer = Peer.peers[0];
    if (!peer?.localDescription) throw new Error("Peer has no local answer");
    return peer;
  });
  expect(actions).toHaveLength(1);
  peer.gather();
  await vi.waitFor(() => expect(actions).toHaveLength(2));
  peer.channel.dispatchEvent(new Event("open"));
  return peer;
}

function emitData(channel: Channel, data: Uint8Array) {
  for (let offset = 0; offset < data.length; offset += 32 * 1024 - 1) {
    const payload = data.subarray(offset, offset + 32 * 1024 - 1);
    const frame = new Uint8Array(payload.length + 1);
    frame[0] = 1;
    frame.set(payload, 1);
    channel.emit(frame);
  }
}

it("saves a file over 64 MiB in disk-confirmed windows and publishes its verified bytes", async () => {
  const window = 2 * 1024 * 1024;
  const contents = Buffer.alloc(65 * 1024 * 1024 + 3);
  for (let offset = 0; offset < contents.length; offset += window) contents.fill(offset / window, offset, offset + Math.min(window, contents.length - offset));
  const checksum = createHash("sha256").update(contents).digest();
  const written = createHash("sha256");
  const firstWrite = Promise.withResolvers<void>();
  let saved = 0;
  const writable = {
    write: vi.fn(async (part: Uint8Array) => {
      if (saved === 0) await firstWrite.promise;
      saved += part.length;
      written.update(part);
    }),
    close: vi.fn(async () => undefined),
    abort: vi.fn(async () => undefined),
  };
  const actions = stubSignaling({ size: contents.length, checksum, windowed: true });
  const download = saveWorkspaceDownload("ws", source, { createWritable: async () => writable }, new AbortController().signal);
  const { channel } = await answerPeer(actions);

  emitData(channel, contents.subarray(0, window));
  expect(channel.send).not.toHaveBeenCalled();
  expect(writable.close).not.toHaveBeenCalled();
  firstWrite.resolve();
  await vi.waitFor(() => expect(channel.send).toHaveBeenCalledOnce());
  for (let offset = window; offset < contents.length; offset += window) {
    emitData(channel, contents.subarray(offset, offset + window));
    await Promise.resolve();
  }
  channel.emit(finish(contents.length, checksum));
  const fullWindows = Math.floor(contents.length / window);
  await vi.waitFor(() => expect(channel.send).toHaveBeenCalledTimes(fullWindows + 1));
  const acknowledgements = channel.send.mock.calls.slice(0, -1).map(([frame]) =>
    frame instanceof ArrayBuffer ? [new DataView(frame).getUint8(0), Number(new DataView(frame).getBigUint64(1))] : null);
  expect(acknowledgements).toEqual(Array.from({ length: fullWindows }, (_, index) => [4, window * (index + 1)]));
  expect(writable.close).not.toHaveBeenCalled();
  channel.drain();
  await download;
  expect(saved).toBe(contents.length);
  expect(written.digest()).toEqual(checksum);
  expect(writable.close).toHaveBeenCalledOnce();
  expect(writable.abort).not.toHaveBeenCalled();
});

it.each(["disk", "memory"] as const)("resumes a file staged in %s from its last completed window over a new peer", async (staging) => {
  const offset = 2 * 1024 * 1024;
  const contents = Buffer.alloc(offset + 4, 91);
  contents.set(bytes, offset);
  const checksum = createHash("sha256").update(contents).digest();
  const written = createHash("sha256");
  const writable = {
    write: vi.fn(async (part: Uint8Array) => { written.update(part); }),
    close: vi.fn(async () => undefined),
    abort: vi.fn(async () => undefined),
  };
  const actions = stubSignaling({ size: contents.length, checksum, windowed: true, resume: { offset, suffix_sha256: digest.toString("hex") } });
  const { signal } = new AbortController();
  const result = staging === "disk"
    ? saveWorkspaceDownload("ws", source, { createWritable: async () => writable }, signal)
    : receiveWorkspaceDownload("ws", source, signal);
  const first = await answerPeer(actions);
  emitData(first.channel, contents.subarray(0, offset));
  await vi.waitFor(() => expect(first.channel.send).toHaveBeenCalledOnce());
  emitData(first.channel, bytes.subarray(0, 2));
  first.connectionState = "failed";
  first.onconnectionstatechange?.();
  const second = await vi.waitFor(() => {
    const peer = Peer.peers[1];
    if (!peer?.localDescription) throw new Error("No resumed peer answer");
    return peer;
  });
  second.gather();
  await vi.waitFor(() => expect(actions).toContainEqual(expect.objectContaining({ action: "answer", session_id: "resumed-session" })));
  expect(actions).toContainEqual({ ...source, action: "offer", resume: { offset, sha256: checksum.toString("hex") } });
  expect(writable.write).toHaveBeenCalledTimes(staging === "disk" ? 1 : 0);
  emitData(second.channel, bytes);
  second.channel.emit(finish());
  await vi.waitFor(() => expect(second.channel.send).toHaveBeenCalledOnce());
  second.channel.drain();
  const file = await result;
  expect(first.close).toHaveBeenCalledOnce();
  if (file) expect(Buffer.from(await file.arrayBuffer()).equals(contents)).toBe(true);
  else expect(written.digest()).toEqual(checksum);
  expect(writable.close).toHaveBeenCalledTimes(staging === "disk" ? 1 : 0);
  expect(writable.abort).not.toHaveBeenCalled();
});

it("aborts the already-staged file and sends no window receipt when canceled during a disk write", async () => {
  const block = new Uint8Array(2 * 1024 * 1024);
  const diskWrite = Promise.withResolvers<void>();
  const writable = {
    write: vi.fn(() => diskWrite.promise),
    close: vi.fn(async () => undefined),
    abort: vi.fn(async () => undefined),
  };
  const actions = stubSignaling({ size: block.length + 1, windowed: true });
  const controller = new AbortController();
  const download = saveWorkspaceDownload("ws", source, { createWritable: async () => writable }, controller.signal);
  const cancelled = expect(download).rejects.toMatchObject({ name: "AbortError" });
  const { channel } = await answerPeer(actions);
  emitData(channel, block);
  expect(writable.write).toHaveBeenCalledOnce();
  controller.abort();
  await cancelled;
  diskWrite.resolve();
  await Promise.resolve();
  expect(channel.send).not.toHaveBeenCalled();
  expect(writable.close).not.toHaveBeenCalled();
  expect(writable.abort).toHaveBeenCalledOnce();
  expect(actions.at(-1)).toEqual({ ...source, action: "cancel", session_id: "session" });
});

it("saves an ordinary download to the selected file when the runtime uses the legacy protocol", async () => {
  const writable = {
    write: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
    abort: vi.fn(async () => undefined),
  };
  const actions = stubSignaling();
  const download = saveWorkspaceDownload("ws", source, { createWritable: async () => writable }, new AbortController().signal);
  const { channel } = await answerPeer(actions);
  channel.emit(Uint8Array.of(1, ...bytes));
  expect(writable.write).not.toHaveBeenCalled();
  channel.emit(finish());
  await vi.waitFor(() => expect(channel.send).toHaveBeenCalledOnce());
  channel.drain();
  await download;
  expect(writable.write).toHaveBeenCalledExactlyOnceWith(bytes);
  expect(writable.close).toHaveBeenCalledOnce();
  expect(writable.abort).not.toHaveBeenCalled();
});

beforeEach(() => {
  auth.user.id = "account";
  Peer.peers = [];
  vi.stubGlobal("RTCPeerConnection", Peer);
  vi.stubGlobal("crypto", webcrypto);
  setApiInstance(new ApiClient("https://api.example.test"));
});
afterEach(() => {
  onlineManager.setOnline(true);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each([
  { ice: "complete", renewStatus: undefined },
  { ice: "complete", renewStatus: 204 },
  { ice: "partial relay", renewStatus: undefined },
])("receives the verified binary stream with $ice ICE (renew status: $renewStatus)", async ({ ice, renewStatus }) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const actions = stubSignaling({ renewStatus });
  const pending = receiveWorkspaceDownload("ws", source, new AbortController().signal);
  void pending.catch(() => undefined);
  await vi.advanceTimersByTimeAsync(0);
  const peer = Peer.peers[0];
  if (!peer?.localDescription) throw new Error("Peer has no local answer");
  const sdp = ice === "partial relay"
    ? "v=0\r\na=candidate:1 1 udp 16777215 192.0.2.2 42000 typ relay\r\n"
    : "answer with candidates";
  if (ice === "partial relay") {
    peer.localDescription = { type: "answer", sdp };
    peer.dispatchEvent(new Event("icecandidate"));
    await vi.advanceTimersByTimeAsync(999);
    expect(actions).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
  } else {
    peer.gather();
    await vi.advanceTimersByTimeAsync(0);
  }
  peer.channel.dispatchEvent(new Event("open"));
  expect(peer.configuration.iceTransportPolicy).toBe("relay");
  expect(peer.createDataChannel).toHaveBeenCalledWith("workspace-transfer-v1", { id: 0, ordered: true, negotiated: true });
  expect(peer.channel.binaryType).toBe("arraybuffer");
  expect(actions[1]).toEqual({ ...source, action: "answer", session_id: "session", sdp: { type: "answer", sdp } });
  peer.channel.emit(Uint8Array.of(1, ...bytes.subarray(0, 2)));
  peer.channel.emit(Uint8Array.of(1, ...bytes.subarray(2)));
  expect(peer.channel.send).not.toHaveBeenCalled();
  peer.channel.emit(finish());
  await vi.waitFor(() => expect(peer.channel.send).toHaveBeenCalledOnce());
  expect(peer.close).not.toHaveBeenCalled();
  // Chromium does not reliably observe the remote DataChannel close event.
  peer.channel.drain();
  const blob = await pending;

  expect(new Uint8Array(await blob.arrayBuffer())).toEqual(bytes);
  const receipt = finish();
  receipt[0] = 3;
  expect(peer.channel.send).toHaveBeenCalledExactlyOnceWith(receipt);
  expect(peer.close).toHaveBeenCalledOnce();
  expect(actions).toHaveLength(2);
});

it.each([undefined, 204, 403])("renews only negotiated long transfers and closes a revoked download (renew status: %s)", async (renewStatus) => {
  vi.useFakeTimers();
  const actions = stubSignaling({ renewStatus });
  const pending = receiveWorkspaceDownload("ws", source, new AbortController().signal);
  const rejected = renewStatus === 403 ? expect(pending).rejects.toMatchObject({ reason: "unavailable" }) : undefined;
  const peer = await answerPeer(actions);
  peer.channel.emit(Uint8Array.of(1, ...bytes.subarray(0, 2)));
  await vi.advanceTimersByTimeAsync(24_000);
  expect(actions).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(1_100);

  if (renewStatus === undefined) {
    expect(actions).toHaveLength(2);
  } else {
    expect(actions[2]).toEqual({ ...source, action: "renew", session_id: "session" });
  }
  if (renewStatus === 204) {
    peer.channel.emit(Uint8Array.of(1, ...bytes.subarray(2)));
    await vi.advanceTimersByTimeAsync(25_000);
    expect(actions[3]).toEqual({ ...source, action: "renew", session_id: "session" });
  }
  if (rejected) {
    await rejected;
    expect(peer.channel.send).not.toHaveBeenCalled();
    expect(actions[3]).toEqual({ ...source, action: "cancel", session_id: "session" });
  } else {
    if (renewStatus === undefined) peer.channel.emit(Uint8Array.of(1, ...bytes.subarray(2)));
    peer.channel.emit(finish());
    await vi.waitFor(() => expect(peer.channel.send).toHaveBeenCalledOnce());
    peer.channel.drain();
    const blob = await pending;
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(bytes);
  }
  expect(peer.close).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(actions).toHaveLength(renewStatus === undefined ? 2 : 4);
});

it("recovers a briefly unavailable renewal without restarting the binary download", async () => {
  vi.useFakeTimers();
  const actions = stubSignaling({ renewStatus: [503, 204] });
  const transfer = receiveWorkspaceDownload("ws", source, new AbortController().signal);
  void transfer.catch(() => undefined);
  const peer = await answerPeer(actions);
  peer.channel.emit(Uint8Array.of(1, ...bytes.subarray(0, 2)));

  await vi.advanceTimersByTimeAsync(26_100);
  expect(actions).toEqual([
    { ...source, action: "offer" },
    expect.objectContaining({ action: "answer", session_id: "session" }),
    { ...source, action: "renew", session_id: "session" },
    { ...source, action: "renew", session_id: "session" },
  ]);
  expect(peer.close).not.toHaveBeenCalled();
  peer.channel.emit(Uint8Array.of(1, ...bytes.subarray(2)));
  peer.channel.emit(finish());
  await vi.waitFor(() => expect(peer.channel.send).toHaveBeenCalledOnce());
  peer.channel.drain();
  const blob = await transfer;
  expect(new Uint8Array(await blob.arrayBuffer())).toEqual(bytes);
  expect(Peer.peers).toHaveLength(1);
});

it("resumes an authorized download renewal on the original peer once back online", async () => {
  vi.useFakeTimers();
  const actions = stubSignaling({ renewStatus: 204 });
  const transfer = receiveWorkspaceDownload("ws", source, new AbortController().signal);
  void transfer.catch(() => undefined);
  const peer = await answerPeer(actions);
  peer.channel.emit(Uint8Array.of(1, ...bytes.subarray(0, 2)));
  onlineManager.setOnline(false);
  await vi.advanceTimersByTimeAsync(29_000);
  expect(actions).toEqual([
    { ...source, action: "offer" },
    expect.objectContaining({ action: "answer", session_id: "session" }),
  ]);
  onlineManager.setOnline(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(actions.at(-1)).toEqual({ ...source, action: "renew", session_id: "session" });
  peer.channel.emit(Uint8Array.of(1, ...bytes.subarray(2)));
  peer.channel.emit(finish());
  await vi.waitFor(() => expect(peer.channel.send).toHaveBeenCalledOnce());
  peer.channel.drain();
  expect(new Uint8Array(await (await transfer).arrayBuffer())).toEqual(bytes);
  expect(Peer.peers).toHaveLength(1);
});

it.each(["HTTP failure", "offline"] as const)("discards the incomplete download when its lease expires after %s", async (reason) => {
  vi.useFakeTimers();
  const expires = Date.now() + 60_000;
  const actions = stubSignaling({ renewStatus: 503 });
  const transfer = receiveWorkspaceDownload("ws", source, new AbortController().signal);
  const failed = expect(transfer).rejects.toMatchObject({ reason: "connection" });
  const peer = await answerPeer(actions);
  if (reason === "offline") onlineManager.setOnline(false);
  peer.channel.emit(Uint8Array.of(1, ...bytes.subarray(0, 1)));
  await vi.advanceTimersByTimeAsync(30_000);
  peer.channel.emit(Uint8Array.of(1, ...bytes.subarray(1, 2)));

  await vi.advanceTimersByTimeAsync(expires - Date.now() - 1);
  expect(peer.close).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await failed;
  expect(peer.channel.send).not.toHaveBeenCalled();
  expect(peer.close).toHaveBeenCalledOnce();
  if (reason === "offline") {
    expect(actions).toEqual([
      { ...source, action: "offer" },
      expect.objectContaining({ action: "answer", session_id: "session" }),
    ]);
  } else expect(actions.at(-1)).toEqual({ ...source, action: "cancel", session_id: "session" });
});

it.each(["valid", "expired", "account changed"] as const)("only cancels the original offline download if its authorization is still valid (%s)", async (outcome) => {
  vi.useFakeTimers();
  const actions = stubSignaling({ renewStatus: 204 });
  const controller = new AbortController();
  const transfer = receiveWorkspaceDownload("ws", source, controller.signal);
  const cancelled = expect(transfer).rejects.toMatchObject({ name: "AbortError" });
  const peer = await answerPeer(actions);
  peer.channel.emit(Uint8Array.of(1, ...bytes.subarray(0, 1)));
  onlineManager.setOnline(false);
  controller.abort();
  await cancelled;
  expect(peer.close).toHaveBeenCalledOnce();
  expect(actions).toHaveLength(2);

  if (outcome === "account changed") auth.user.id = "another-account";
  if (outcome === "expired") await vi.advanceTimersByTimeAsync(60_001);
  onlineManager.setOnline(true);
  await vi.advanceTimersByTimeAsync(0);
  onlineManager.setOnline(false);
  onlineManager.setOnline(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(actions.slice(2)).toEqual(outcome === "valid"
    ? [{ ...source, action: "cancel", session_id: "session" }] : []);
});

it("cancels an open download after valid chunks stop arriving", async () => {
  vi.useFakeTimers();
  const actions = stubSignaling();
  const pending = receiveWorkspaceDownload("ws", source, new AbortController().signal);
  const interrupted = expect(pending).rejects.toMatchObject({ reason: "connection" });
  const peer = await answerPeer(actions);

  await vi.advanceTimersByTimeAsync(25_000);
  peer.channel.emit(Uint8Array.of(1, ...bytes.subarray(0, 2)));
  await vi.advanceTimersByTimeAsync(34_000);
  expect(peer.close).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1_001);
  await interrupted;

  expect(peer.channel.send).not.toHaveBeenCalled();
  expect(peer.close).toHaveBeenCalledOnce();
  expect(actions.at(-1)).toEqual({ ...source, action: "cancel", session_id: "session" });
});

it("continues an interrupted download over the original peer before the inactivity deadline", async () => {
  vi.useFakeTimers();
  const actions = stubSignaling();
  const result = receiveWorkspaceDownload("ws", source, new AbortController().signal);
  const peer = await answerPeer(actions);
  emitData(peer.channel, bytes.subarray(0, 2));
  peer.connectionState = "disconnected";
  peer.onconnectionstatechange?.();
  await vi.advanceTimersByTimeAsync(6_000);
  expect(peer.close).not.toHaveBeenCalled();
  expect(peer.channel.send).not.toHaveBeenCalled();

  peer.connectionState = "connected";
  peer.onconnectionstatechange?.();
  emitData(peer.channel, bytes.subarray(2));
  peer.channel.emit(finish());
  peer.channel.drain();
  const blob = await result;
  expect(new Uint8Array(await blob.arrayBuffer())).toEqual(bytes);
  expect(Peer.peers).toHaveLength(1);
  expect(actions).toHaveLength(2);
});

it.each([
  ["corrupt payload", Uint8Array.of(1, 0, 255, 128, 2), true],
  ["incomplete payload", Uint8Array.of(1, 0, 255), true],
  ["oversized payload", Uint8Array.of(1, ...bytes, 4), false],
  ["text frame", "not binary", false],
] as const)("rejects %s, sends no receipt, and cancels the failed session", async (_name, frame, needsFinish) => {
  const actions = stubSignaling();
  const pending = receiveWorkspaceDownload("ws", source, new AbortController().signal);
  const outcome = expect(pending).rejects.toMatchObject({ reason: "integrity" });
  const peer = await answerPeer(actions);
  peer.channel.emit(frame);
  if (needsFinish) peer.channel.emit(finish());
  await outcome;
  expect(peer.channel.send).not.toHaveBeenCalled();
  expect(peer.close).toHaveBeenCalledOnce();
  expect(actions[2]).toEqual({ ...source, action: "cancel", session_id: "session" });
});

it.each([undefined, true])("declines an in-memory file over 64 MiB and cancels the offer (windowed: %s)", async (windowed) => {
  const actions = stubSignaling({ size: 64 * 1024 * 1024 + 1, windowed });
  await expect(receiveWorkspaceDownload("ws", source, new AbortController().signal)).rejects.toMatchObject({ reason: "too_large" });
  expect(Peer.peers).toHaveLength(0);
  expect(actions[1]).toEqual({ ...source, action: "cancel", session_id: "session" });
});

it.each([false, true])("aborts ICE gathering and only signals cancel under the original account (account changed: %s)", async (switchAccount) => {
  const actions = stubSignaling();
  const controller = new AbortController();
  const pending = receiveWorkspaceDownload("ws", source, controller.signal);
  await vi.waitFor(() => expect(Peer.peers[0]?.setLocalDescription).toHaveBeenCalledOnce());
  if (switchAccount) auth.user.id = "another-account";
  controller.abort();

  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(Peer.peers[0]?.close).toHaveBeenCalledOnce();
  expect(actions).toEqual([
    { ...source, action: "offer" },
    ...(switchAccount ? [] : [{ ...source, action: "cancel", session_id: "session" }]),
  ]);
});

it("surfaces a changed preview revision before creating a peer", async () => {
  const fetchMock = vi.fn().mockResolvedValue(Response.json({ code: "workspace_download_revision_changed" }, { status: 409 }));
  vi.stubGlobal("fetch", fetchMock);
  await expect(receiveWorkspaceDownload("ws", { ...source, snapshot_id: "a".repeat(64) }, new AbortController().signal))
    .rejects.toMatchObject({ reason: "revision_changed" });
  expect(fetchMock).toHaveBeenCalledOnce();
  expect(Peer.peers).toHaveLength(0);
});

it.each([
  { contentRevision: undefined, reason: "unavailable" },
  { contentRevision: "b".repeat(64), reason: "revision_changed" },
])("does not open a new peer for an unconfirmed pinned download ($reason)", async ({ contentRevision, reason }) => {
  const actions = stubSignaling({ contentRevision });
  const pinned = { ...source, snapshot_id: "a".repeat(64) };
  const pending = receiveWorkspaceDownload("ws", pinned, new AbortController().signal);
  const outcome = pending.then((blob) => ({ blob }), (error: unknown) => ({ error }));
  await vi.waitFor(() => expect(actions.length > 1 || Peer.peers.length > 0).toBe(true));
  if (Peer.peers[0]) {
    const peer = await answerPeer(actions);
    emitData(peer.channel, bytes);
    peer.channel.emit(finish());
    peer.channel.drain();
  }
  expect(await outcome).toMatchObject({ error: { reason } });
  expect(Peer.peers).toHaveLength(0);
  expect(actions).toEqual([{ ...pinned, action: "offer" }, { ...pinned, action: "cancel", session_id: "session" }]);
});

it("downloads bytes when the runtime confirms the pinned revision", async () => {
  const snapshot = "a".repeat(64);
  const actions = stubSignaling({ contentRevision: snapshot });
  const result = receiveWorkspaceDownload("ws", { ...source, snapshot_id: snapshot }, new AbortController().signal);
  const peer = await answerPeer(actions);
  emitData(peer.channel, bytes);
  peer.channel.emit(finish());
  peer.channel.drain();
  expect(new Uint8Array(await (await result).arrayBuffer())).toEqual(bytes);
  expect(actions).toHaveLength(2);
});

it.each([404, 409, 501])("reports an unavailable signal (%i) without a file-content fallback", async (status) => {
  const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status }));
  vi.stubGlobal("fetch", fetchMock);
  await expect(receiveWorkspaceDownload("ws", source, new AbortController().signal)).rejects.toMatchObject({ reason: "unavailable" });
  expect(fetchMock).toHaveBeenCalledExactlyOnceWith(`${signalingPath}?lease=1&windowed=1`, expect.objectContaining({ method: "POST" }));
  expect(Peer.peers).toHaveLength(0);
});
