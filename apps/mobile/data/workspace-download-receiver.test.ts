// @vitest-environment node
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { receiveWorkspaceDownloadFrames } from "./workspace-download-receiver";

function fixture() {
  const target = new EventTarget();
  const send = vi.fn<(data: Uint8Array) => void>();
  const channel = Object.assign(target, { send }) as unknown as Parameters<typeof receiveWorkspaceDownloadFrames>[0];
  const bytes = Uint8Array.of(0, 7, 253, 255);
  const digest = createHash("sha256").update(bytes).digest();
  const manifest = { size: bytes.length, sha256: digest.toString("hex") };
  const control = new AbortController();
  const finalFrame = new Uint8Array(41);
  finalFrame[0] = 2;
  new DataView(finalFrame.buffer).setUint32(5, bytes.length);
  finalFrame.set(digest, 9);
  const frame = (data: ArrayBuffer) => target.dispatchEvent(new MessageEvent("message", { data }));
  return { channel, target, send, manifest, control, finalFrame, frame };
}

describe("native workspace binary download", () => {
  it("streams ordered chunks to the sink and acknowledges only a verified manifest", async () => {
    const f = fixture();
    const write = vi.fn();
    const result = receiveWorkspaceDownloadFrames(f.channel, f.manifest, write, f.control.signal);
    f.frame(Uint8Array.of(1, 0, 7).buffer);
    f.frame(Uint8Array.of(1, 253, 255).buffer);
    expect(write.mock.calls.map(([bytes]) => Array.from(bytes))).toEqual([[0, 7], [253, 255]]);
    expect(f.send).not.toHaveBeenCalled();
    f.frame(f.finalFrame.buffer);
    expect(f.send).toHaveBeenCalledExactlyOnceWith(f.finalFrame);
    expect(f.finalFrame[0]).toBe(3);
    f.target.dispatchEvent(new Event("close"));
    await expect(result).resolves.toBeUndefined();
  });

  it("rejects corrupted content despite a valid trailer digest", async () => {
    const f = fixture();
    const result = receiveWorkspaceDownloadFrames(f.channel, f.manifest, vi.fn(), f.control.signal);
    f.frame(Uint8Array.of(1, 1, 7, 253, 255).buffer);
    f.frame(f.finalFrame.buffer);
    await expect(result).rejects.toThrow("checksum");
    expect(f.send).not.toHaveBeenCalled();
  });

  it("acknowledges a written window and finishes on the same stream after a pause", async () => {
    const f = fixture();
    const window = 2 * 1024 * 1024;
    const bytes = new Uint8Array(window + 1).fill(17);
    const digest = createHash("sha256").update(bytes).digest();
    const written = createHash("sha256");
    let offset = 0;
    f.send.mockImplementation((frame) => {
      const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
      if (frame[0] === 4) expect([frame.byteLength, view.getBigUint64(1), offset]).toEqual([9, BigInt(window), window]);
      else expect([frame[0], offset]).toEqual([3, bytes.length]);
    });
    const result = receiveWorkspaceDownloadFrames(f.channel, {
      size: bytes.length, sha256: digest.toString("hex"), windowed: true,
    }, (chunk) => {
      written.update(chunk);
      offset += chunk.length;
    }, f.control.signal);
    for (let start = 0; start < window; start += 32 * 1024 - 1) {
      const chunk = bytes.subarray(start, Math.min(start + 32 * 1024 - 1, window));
      const frame = new Uint8Array(chunk.length + 1);
      frame[0] = 1;
      frame.set(chunk, 1);
      f.frame(frame.buffer);
    }
    expect(f.send).toHaveBeenCalledOnce();
    f.frame(Uint8Array.of(1, 17).buffer);
    new DataView(f.finalFrame.buffer).setUint32(5, bytes.length);
    f.finalFrame.set(digest, 9);
    f.frame(f.finalFrame.buffer);
    f.target.dispatchEvent(new Event("close"));
    await expect(result).resolves.toBeUndefined();
    expect(f.send).toHaveBeenCalledTimes(2);
    expect(written.digest()).toEqual(digest);
  });

  it("stops writing and never acknowledges a canceled download", async () => {
    const f = fixture();
    const write = vi.fn();
    const result = receiveWorkspaceDownloadFrames(f.channel, f.manifest, write, f.control.signal);
    f.frame(Uint8Array.of(1, 0, 7).buffer);
    f.control.abort();
    await expect(result).rejects.toThrow();
    f.frame(Uint8Array.of(1, 253, 255).buffer);
    expect(write).toHaveBeenCalledTimes(1);
    expect(f.send).not.toHaveBeenCalled();
  });
});
