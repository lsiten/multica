// @vitest-environment node
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { onlineManager } from "@tanstack/react-query";
import type { RuntimeDevice } from "@multica/core/types";
import { downloadProjectFile } from "./project-file-download";
import { pinWorkspaceFilePreview, type ProjectDirectorySource } from "./project-directory";
import { currentSessionEpoch, invalidateSessionEpoch } from "./session-epoch";
import { ApiError } from "./api";

const mocks = vi.hoisted(() => ({
  files: new Map<string, Uint8Array[]>(),
  signal: vi.fn(),
  resolveItem: vi.fn(),
  peer: { constructor: undefined as (new () => EventTarget) | undefined },
}));

vi.mock("./api", () => ({
  ApiError: class extends Error {
    constructor(message: string, readonly status: number, readonly body?: unknown, readonly retryAfterMs?: number) { super(message); }
  },
  api: {
    getToken: () => "fixture-session",
    signalWorkspaceDownload: mocks.signal,
    resolveWorkspaceItem: mocks.resolveItem,
  },
}));

vi.mock("./native-workspace-rtc", () => ({
  loadNativePeerConnection: async () => mocks.peer.constructor,
}));

vi.mock("expo-file-system", () => ({
  Paths: { cache: "file:///cache" },
  FileMode: { ReadWrite: "rw" },
  Directory: class {
    uri: string;
    constructor(...parts: string[]) { this.uri = parts.join("/"); }
    create() {}
    delete() {
      for (const uri of mocks.files.keys()) {
        if (uri.startsWith(this.uri + "/")) mocks.files.delete(uri);
      }
    }
  },
  File: class {
    uri: string;
    constructor(folder: { uri: string }, name: string) { this.uri = folder.uri + "/" + name; }
    create() { mocks.files.set(this.uri, []); }
    open() {
      let offset = 0;
      const chunks = mocks.files.get(this.uri)!;
      return {
        get offset() { return offset; },
        set offset(next: number) { offset = next; },
        close() {},
        writeBytes: (chunk: Uint8Array) => {
          let length = 0;
          const index = chunks.findIndex((part) => {
            if (length + part.length > offset) return true;
            length += part.length;
            return false;
          });
          if (index >= 0) {
            const replaced = Buffer.concat(chunks.slice(index));
            const start = offset - length;
            const merged = new Uint8Array(Math.max(replaced.length, start + chunk.length));
            merged.set(replaced);
            merged.set(chunk, start);
            chunks.splice(index, chunks.length - index, merged);
          } else chunks.push(chunk.slice());
          offset += chunk.length;
        },
      };
    }
    moveSync(destination: { uri: string }) {
      const chunks = mocks.files.get(this.uri);
      if (!chunks) throw new Error("Staging file missing");
      mocks.files.set(destination.uri, chunks);
      mocks.files.delete(this.uri);
    }
  },
}));

const source: ProjectDirectorySource = {
  workspaceId: "workspace", workspaceSlug: "test", userId: "user", projectId: "project",
  resourceId: "registered-folder", runtimeId: "owning-runtime", rootPath: "/work",
};
const payload = Uint8Array.of(2, 3, 255);
const digest = createHash("sha256").update(payload).digest();
const contentRevision = "b".repeat(64);

function fixture(mutator?: (frame: Uint8Array) => void, deferredTransfer = false, offeredRevision: string | null = contentRevision) {
  const channel = Object.assign(new EventTarget(), {
    send: vi.fn((frame: Uint8Array) => {
      if (frame[0] === 3) queueMicrotask(() => channel.dispatchEvent(new Event("close")));
    }),
  });
  const deliver = (chunk: Uint8Array) => {
    const data = Uint8Array.of(1, ...chunk);
    mutator?.(data);
    channel.dispatchEvent(new MessageEvent("message", { data: data.buffer }));
  };
  const finish = (size = payload.length, checksum = digest) => {
    const end = new Uint8Array(41);
    end[0] = 2;
    new DataView(end.buffer).setUint32(5, size);
    end.set(checksum, 9);
    channel.dispatchEvent(new MessageEvent("message", { data: end.buffer }));
  };
  const publish = () => { deliver(payload); finish(); };
  let peer: Peer;
  let initialGatheringState = "complete";
  class Peer extends EventTarget {
    connectionState = "connected";
    iceGatheringState = initialGatheringState;
    localDescription = { sdp: "answer-sdp" };
    constructor() { super(); peer = this; }
    async setRemoteDescription() {}
    async createAnswer() { return { type: "answer", sdp: "answer-sdp" }; }
    async setLocalDescription() {}
    createDataChannel() { return channel; }
    close() {}
  }
  mocks.peer.constructor = Peer;
  mocks.signal.mockImplementation(async (_workspace, request: { action: string }) => {
    if (request.action === "offer") {
      return {
        session_id: "peer-session", sdp: { type: "offer", sdp: "offer-sdp" },
        expires_at: new Date(Date.now() + 30_000).toISOString(),
        size: payload.length, sha256: digest.toString("hex"), ice: { ice_servers: [] },
        content_revision: offeredRevision ?? undefined,
        ...(deferredTransfer ? { lease_expires_at: new Date(Date.now() + 60_000).toISOString() } : {}),
      };
    }
    if (request.action === "answer" && !deferredTransfer) publish();
  });
  const connectionState = (state: string) => {
    peer.connectionState = state;
    peer.dispatchEvent(new Event("connectionstatechange"));
  };
  const holdIce = () => { initialGatheringState = "gathering"; };
  const relayCandidate = () => {
    peer.localDescription = { sdp: "v=0\r\na=candidate:1 1 udp 16777215 192.0.2.2 42000 typ relay\r\n" };
    peer.dispatchEvent(new Event("icecandidate"));
  };
  return Object.assign(channel, { publish, deliver, finish, connectionState, holdIce, relayCandidate });
}

describe("project file native download", () => {
  beforeEach(() => {
    mocks.files.clear();
    mocks.signal.mockReset();
    mocks.resolveItem.mockReset().mockResolvedValue({
      path: "directory/example.bin", directory: false, file_id: "selected-file",
      size: payload.length, content_revision: contentRevision,
    });
  });
  afterEach(() => {
    onlineManager.setOnline(true);
    vi.useRealTimers();
  });

  it("rewinds the native staging file to the last window on a new peer", async () => {
    const channel = fixture(undefined, true);
    const offset = 2 * 1024 * 1024;
    const prefix = new Uint8Array(offset).fill(71);
    const expected = Buffer.concat([prefix, payload]);
    const checksum = createHash("sha256").update(expected).digest("hex");
    mocks.resolveItem.mockResolvedValue({ path: "directory/example.bin", directory: false, file_id: "selected-file", size: expected.length, content_revision: contentRevision });
    const sign = mocks.signal.getMockImplementation()!;
    mocks.signal.mockImplementation(async (workspace, request, signal) => {
      const original = await sign(workspace, request, signal);
      if (request.action !== "offer") return original;
      return { ...original, size: expected.length, sha256: checksum, windowed: true, resumable: true,
        ...(request.resume && { session_id: "resumed-session", resume: { offset, suffix_sha256: digest.toString("hex") } }) };
    });
    const download = downloadProjectFile(source, "directory/example.bin", new AbortController().signal);
    await vi.waitFor(() => expect(mocks.signal).toHaveBeenCalledWith("workspace", expect.objectContaining({ action: "answer", session_id: "peer-session" }), expect.anything()));
    for (let position = 0; position < offset; position += 32 * 1024 - 1) {
      channel.deliver(prefix.subarray(position, position + 32 * 1024 - 1));
    }
    expect(channel.send).toHaveBeenCalledOnce();
    // A tentative chunk beyond the completed window must be overwritten.
    channel.deliver(Uint8Array.of(99));
    channel.connectionState("failed");
    await vi.waitFor(() => expect(mocks.signal).toHaveBeenCalledWith("workspace", expect.objectContaining({ action: "answer", session_id: "resumed-session" }), expect.anything()));
    expect(mocks.signal).toHaveBeenCalledWith("workspace", expect.objectContaining({ action: "offer", resume: { offset, sha256: checksum } }), expect.anything());
    channel.deliver(payload);
    channel.finish(payload.length, digest);
    const uri = await download;
    expect(Buffer.concat(mocks.files.get(uri) ?? []).equals(expected)).toBe(true);
    expect(mocks.files.size).toBe(1);
  });

  it.each(["download", "cancel"] as const)("handles explicit %s while a relay answer is available and ICE still gathers", async (action) => {
    vi.useFakeTimers();
    const channel = fixture(undefined, true);
    const controller = new AbortController();
    const signaling = mocks.signal.getMockImplementation();
    if (!signaling) throw new Error("Missing signaling fixture");
    mocks.signal.mockImplementation(async (workspace, command, signal) => {
      if (command.action === "answer") channel.publish();
      return signaling(workspace, command, signal);
    });
    channel.holdIce();
    const transfer = downloadProjectFile(source, "directory/example.bin", controller.signal);
    const outcome = transfer.then((uri) => ({ uri }), (error: unknown) => ({ error }));
    await vi.advanceTimersByTimeAsync(0);
    channel.relayCandidate();
    await vi.advanceTimersByTimeAsync(999);
    expect(mocks.signal.mock.calls.map(([, command]) => command.action)).toEqual(["offer"]);
    if (action === "cancel") controller.abort();
    await vi.advanceTimersByTimeAsync(1);

    expect(mocks.signal.mock.calls.map(([, command]) => command.action)).toEqual(["offer", action === "cancel" ? "cancel" : "answer"]);
    if (action === "cancel") {
      expect(await outcome).toMatchObject({ error: { name: "AbortError" } });
      expect(mocks.files.size).toBe(0);
    } else {
      expect(await outcome).toMatchObject({ uri: expect.stringMatching(/example\.bin$/) });
      expect([...mocks.files.values()]).toEqual([[payload]]);
    }
  });

  it.each(["resumed", "expired"] as const)("cleans up or completes the staged download when offline authorization is %s", async (outcome) => {
    vi.useFakeTimers();
    const channel = fixture(undefined, true);
    const transfer = downloadProjectFile(source, "directory/example.bin", new AbortController().signal);
    void transfer.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    channel.deliver(payload.subarray(0, 1));
    onlineManager.setOnline(false);
    await vi.advanceTimersByTimeAsync(30_000);
    channel.deliver(payload.subarray(1, 2));
    const actions = () => mocks.signal.mock.calls.map(([, command]) => command.action);
    expect(actions()).toEqual(["offer", "answer"]);

    if (outcome === "expired") {
      const expired = expect(transfer).rejects.toMatchObject({ name: "WorkspaceDownloadLeaseExpired" });
      await vi.advanceTimersByTimeAsync(30_000);
      await expired;
      expect(mocks.files.size).toBe(0);
      onlineManager.setOnline(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(actions()).toEqual(["offer", "answer"]);
    } else {
      onlineManager.setOnline(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(actions()).toEqual(["offer", "answer", "renew"]);
      channel.deliver(payload.subarray(2));
      channel.finish();
      const uri = await transfer;
      expect(mocks.files.get(uri)).toEqual([payload.subarray(0, 1), payload.subarray(1, 2), payload.subarray(2)]);
    }
  });

  it.each(["same session", "account changed"] as const)("cleans up an offline cancellation within a renewed lease after %s", async (outcome) => {
    vi.useFakeTimers();
    const channel = fixture(undefined, true);
    const controller = new AbortController();
    const transfer = downloadProjectFile(source, "directory/example.bin", controller.signal);
    const cancelled = expect(transfer).rejects.toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(20_000);
    channel.deliver(payload.subarray(0, 1));
    await vi.advanceTimersByTimeAsync(26_000);
    channel.deliver(payload.subarray(1, 2));
    onlineManager.setOnline(false);
    await vi.advanceTimersByTimeAsync(16_000);
    controller.abort();
    await cancelled;
    expect(mocks.files.size).toBe(0);
    expect(mocks.signal.mock.calls.map(([, command]) => command.action)).toEqual(["offer", "answer", "renew"]);

    if (outcome === "account changed") invalidateSessionEpoch();
    onlineManager.setOnline(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.signal.mock.calls.map(([, command]) => [command.action, command.session_id])).toEqual([
      ["offer", undefined], ["answer", "peer-session"], ["renew", "peer-session"],
      ...(outcome === "same session" ? [["cancel", "peer-session"]] : []),
    ]);
  });

  it.each([503, 403])("keeps the same download on temporary renewal failure but discards it on revocation (%s)", async (status) => {
    vi.useFakeTimers();
    const channel = fixture(undefined, true);
    const defaultSignaling = mocks.signal.getMockImplementation();
    if (!defaultSignaling) throw new Error("Missing signaling fixture");
    let renewals = 0;
    mocks.signal.mockImplementation(async (workspace, command, signal) => {
      if (command.action === "renew" && ++renewals === 1) throw new ApiError("renewal failed", status);
      return defaultSignaling(workspace, command, signal);
    });
    const transfer = downloadProjectFile(source, "directory/example.bin", new AbortController().signal);
    const denied = status === 403 ? expect(transfer).rejects.toMatchObject({ status: 403 }) : undefined;
    await vi.advanceTimersByTimeAsync(26_100);
    if (denied) {
      await denied;
      expect(mocks.files.size).toBe(0);
      expect(channel.send).not.toHaveBeenCalled();
    } else {
      channel.publish();
      const uri = await transfer;
      expect([...mocks.files]).toEqual([[uri, [payload]]]);
    }
    expect(mocks.signal.mock.calls.map(([, command]) => [command.action, command.session_id])).toEqual([
      ["offer", undefined], ["answer", "peer-session"], ["renew", "peer-session"],
      [status === 403 ? "cancel" : "renew", "peer-session"],
    ]);
  });

  it.each([7_000, 40_000])("respects a download renewal wait of %d ms within the original lease", async (retryAfterMs) => {
    vi.useFakeTimers();
    const channel = fixture(undefined, true);
    const signaling = mocks.signal.getMockImplementation();
    if (!signaling) throw new Error("Missing signaling fixture");
    let renewals = 0;
    mocks.signal.mockImplementation(async (workspace, command, signal) => {
      if (command.action === "renew" && ++renewals === 1) {
        throw new ApiError("Renewal throttled", 429, undefined, retryAfterMs);
      }
      return signaling(workspace, command, signal);
    });
    const transfer = downloadProjectFile(source, "directory/example.bin", new AbortController().signal);
    const expiry = retryAfterMs === 40_000
      ? expect(transfer).rejects.toMatchObject({ name: "WorkspaceDownloadLeaseExpired" })
      : undefined;
    await vi.advanceTimersByTimeAsync(25_000);
    channel.deliver(payload.subarray(0, 1));
    await vi.advanceTimersByTimeAsync(retryAfterMs === 40_000 ? 34_999 : 6_999);
    expect(renewals).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    if (expiry) {
      await expiry;
      expect(mocks.files.size).toBe(0);
      expect(renewals).toBe(1);
      return;
    }
    expect(mocks.signal.mock.calls.map(([, command]) => [command.action, command.session_id])).toEqual([
      ["offer", undefined], ["answer", "peer-session"], ["renew", "peer-session"], ["renew", "peer-session"],
    ]);
    channel.deliver(payload.subarray(1));
    channel.finish();
    const uri = await transfer;
    expect(mocks.files.get(uri)).toEqual([payload.subarray(0, 1), payload.subarray(1)]);
  });

  it("authorizes the clicked file, then publishes only verified peer bytes", async () => {
    const channel = fixture();
    const uri = await downloadProjectFile(source, "directory/example.bin", new AbortController().signal);
    expect(uri).toMatch(/\/example\.bin$/);
    expect([...mocks.files]).toEqual([[uri, [payload]]]);
    expect(channel.send).toHaveBeenCalledOnce();
    expect(mocks.resolveItem).toHaveBeenLastCalledWith("workspace", {
      runtime_id: "owning-runtime", project_resource_id: "registered-folder",
      path: "/work", relative_path: "directory/example.bin",
    }, expect.any(AbortSignal));
    expect(mocks.signal.mock.calls.map(([, signal]) => [signal.action, signal.file_id, signal.snapshot_id]))
      .toEqual([["offer", "selected-file", contentRevision], ["answer", "selected-file", contentRevision]]);
  });

  it("downloads the displayed revision through a compatible runtime on the same daemon", async () => {
    fixture();
    const path = "directory/example.bin";
    const pin = pinWorkspaceFilePreview(source, currentSessionEpoch(), {
      path, file_id: "previewed-file", content_revision: contentRevision,
    }, payload.length);
    const browsing = {
      id: source.runtimeId, daemon_id: "source-daemon", workspace_id: source.workspaceId, owner_id: source.userId,
      runtime_mode: "local", status: "online", name: "Browsing", provider: "codex", launch_header: "", device_info: "",
      visibility: "private", last_seen_at: null, created_at: "", updated_at: "", metadata: { capabilities: [] },
    } satisfies RuntimeDevice;
    const sender = { ...browsing, id: "download-runtime", metadata: {
      capabilities: ["workspace-transfer-download-v1", "workspace-transfer-download-revision-v1"],
    } };
    const uri = await downloadProjectFile(source, path, new AbortController().signal, { fileId: "previewed-file" }, pin, [
      browsing, { ...sender, id: "different-workspace", workspace_id: "other" },
      { ...sender, id: "different-daemon", daemon_id: "other" }, sender,
    ]);
    expect([...mocks.files]).toEqual([[uri, [payload]]]);
    expect(mocks.resolveItem).not.toHaveBeenCalled();
    expect(mocks.signal).toHaveBeenNthCalledWith(1, "workspace", expect.objectContaining({
      action: "offer", runtime_id: sender.id, file_id: "previewed-file", snapshot_id: contentRevision,
    }), expect.any(AbortSignal));
    expect(mocks.signal.mock.calls.map(([, signal]) => [signal.action, signal.runtime_id])).toEqual([
      ["offer", sender.id], ["answer", sender.id],
    ]);
  });

  it("refuses a replacement at the selected path before opening a transfer", async () => {
    fixture();
    await expect(downloadProjectFile(source, "directory/example.bin", new AbortController().signal, { fileId: "previewed-file" }))
      .rejects.toThrow("selection changed");
    expect(mocks.signal).not.toHaveBeenCalled();
    expect(mocks.files.size).toBe(0);
  });

  it("does not use a pinned preview across an account session change", async () => {
    fixture();
    const path = "directory/example.bin";
    const pin = pinWorkspaceFilePreview(source, currentSessionEpoch(), {
      path, file_id: "previewed-file", content_revision: contentRevision,
    }, payload.length);
    invalidateSessionEpoch();
    await expect(downloadProjectFile(source, path, new AbortController().signal, undefined, pin))
      .rejects.toThrow("selection changed");
    expect(mocks.resolveItem).not.toHaveBeenCalled();
    expect(mocks.signal).not.toHaveBeenCalled();
  });

  it("reports an expired preview from the signaling server before receiving bytes", async () => {
    fixture();
    mocks.signal.mockRejectedValueOnce(new ApiError("changed", 409, { code: "workspace_download_revision_changed" }));
    await expect(downloadProjectFile(source, "directory/example.bin", new AbortController().signal))
      .rejects.toMatchObject({ name: "WorkspaceDownloadSelectionChangedError" });
    expect(mocks.signal.mock.calls.map(([, signal]) => signal.action)).toEqual(["offer"]);
    expect(mocks.files.size).toBe(0);
  });

  it.each([
    { offeredRevision: null, message: "did not confirm" },
    { offeredRevision: "c".repeat(64), message: "selection changed" },
  ])("rejects an unconfirmed version before staging ($message)", async ({ offeredRevision, message }) => {
    const channel = fixture(undefined, false, offeredRevision);
    await expect(downloadProjectFile(source, "directory/example.bin", new AbortController().signal)).rejects.toThrow(message);
    expect(mocks.files.size).toBe(0);
    expect(channel.send).not.toHaveBeenCalled();
    expect(mocks.signal.mock.calls.map(([, signal]) => signal.action)).toEqual(["offer", "cancel"]);
  });

  it("downloads from a legacy offer when the file selection has no revision", async () => {
    fixture(undefined, false, null);
    mocks.resolveItem.mockResolvedValueOnce({ path: "directory/example.bin", directory: false, file_id: "selected-file", size: payload.length });
    const destination = await downloadProjectFile(source, "directory/example.bin", new AbortController().signal);
    expect(mocks.files.get(destination)).toEqual([payload]);
  });

  it("removes staging and cancels its exact session when integrity fails", async () => {
    const channel = fixture((data) => { data[1] = 42; });
    await expect(downloadProjectFile(source, "directory/example.bin", new AbortController().signal))
      .rejects.toThrow("checksum");
    expect(mocks.files.size).toBe(0);
    expect(channel.send).not.toHaveBeenCalled();
    expect(mocks.signal).toHaveBeenLastCalledWith("workspace", expect.objectContaining({
      action: "cancel", file_id: "selected-file", session_id: "peer-session",
    }));
  });

  it("keeps only staged bytes during a transient disconnect and publishes once verified", async () => {
    vi.useFakeTimers();
    const channel = fixture(undefined, true);
    const pending = downloadProjectFile(source, "directory/example.bin", new AbortController().signal);
    await vi.waitFor(() => expect(mocks.signal.mock.calls.map(([, signal]) => signal.action)).toEqual(["offer", "answer"]));
    channel.deliver(payload.subarray(0, 1));
    channel.connectionState("disconnected");
    await vi.advanceTimersByTimeAsync(6_000);
    const staging = [...mocks.files.entries()];
    expect(staging).toHaveLength(1);
    expect(staging[0]?.[0]).toMatch(/\/\.partial$/);
    expect(staging[0]?.[1]).toEqual([payload.subarray(0, 1)]);
    expect(channel.send).not.toHaveBeenCalled();

    channel.connectionState("connected");
    channel.deliver(payload.subarray(1));
    channel.finish();
    const destination = await pending;
    expect([...mocks.files.keys()]).toEqual([destination]);
    expect(mocks.files.get(destination)).toEqual([payload.subarray(0, 1), payload.subarray(1)]);
    expect(mocks.signal.mock.calls.map(([, signal]) => signal.action)).toEqual(["offer", "answer"]);
  });

  it("stops an in-flight download as soon as the current account changes", async () => {
    const channel = fixture(() => invalidateSessionEpoch());
    await expect(downloadProjectFile(source, "directory/example.bin", new AbortController().signal)).rejects.toThrow();
    expect(mocks.files.size).toBe(0);
    expect(channel.send).not.toHaveBeenCalled();
    expect(mocks.signal.mock.calls.map(([, signal]) => signal.action)).toEqual(["offer", "answer"]);
  });
});
