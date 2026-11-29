import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex } from "@noble/hashes/utils";
import { WORKSPACE_DOWNLOAD_WINDOW_BYTES, type WorkspaceDownloadOffer } from "@multica/core/api/workspace-download";
import type { NativeDataChannel } from "./native-workspace-rtc";

const chunkFrameLimit = 32 * 1024;
const manifestFrameSize = 41;
const channelInactivityMs = 35_000;

export class WorkspaceDownloadConnectionError extends Error {
  constructor() { super("Workspace download connection interrupted"); }
}

export type NativeDownloadCheckpoint = {
  offset: number;
  hash: ReturnType<typeof sha256.create>;
};

export function createNativeDownloadCheckpoint(): NativeDownloadCheckpoint {
  return { offset: 0, hash: sha256.create() };
}

export function receiveWorkspaceDownloadFrames(
  channel: NativeDataChannel,
  manifest: Pick<WorkspaceDownloadOffer, "size" | "sha256" | "windowed" | "resume">,
  write: (chunk: Uint8Array<ArrayBuffer>) => void,
  signal: AbortSignal,
  checkpoint?: NativeDownloadCheckpoint,
): Promise<void> {
  const hash = checkpoint?.hash.clone() ?? sha256.create();
  const expectedHash = manifest.sha256.toLowerCase();
  const start = manifest.resume?.offset ?? 0;
  const streamHash = manifest.resume?.suffix_sha256.toLowerCase() ?? expectedHash;
  let received = start;
  let verified = false;
  return new Promise((resolve, reject) => {
    let deadline = setTimeout(failed, channelInactivityMs);
    const cleanup = () => {
      clearTimeout(deadline);
      signal.removeEventListener("abort", aborted);
      channel.removeEventListener("message", onMessage);
      channel.removeEventListener("close", closed);
      channel.removeEventListener("error", failed);
    };
    function complete() {
      cleanup();
      resolve();
    }
    function closed() {
      if (verified) complete();
      else failed();
    }
    function fail(error: unknown) {
      cleanup();
      reject(error);
    }
    function failed() {
      fail(new WorkspaceDownloadConnectionError());
    }
    function aborted() {
      fail(signal.reason ?? new Error("Workspace download canceled"));
    }
    function onMessage({ data }: { data: unknown }) {
      try {
        if (verified || !(data instanceof ArrayBuffer) || data.byteLength > chunkFrameLimit) {
          throw new Error("Invalid workspace download frame");
        }
        const frame = new Uint8Array(data);
        if (frame[0] === 1 && frame.length > 1 && received + frame.length - 1 <= manifest.size) {
          const chunk = frame.subarray(1);
          if (manifest.windowed && chunk.length > WORKSPACE_DOWNLOAD_WINDOW_BYTES - received % WORKSPACE_DOWNLOAD_WINDOW_BYTES) {
            throw new Error("Workspace download frame crosses a receive window");
          }
          write(chunk);
          hash.update(chunk);
          received += chunk.length;
          if (manifest.windowed && received < manifest.size && received % WORKSPACE_DOWNLOAD_WINDOW_BYTES === 0) {
            if (checkpoint) {
              checkpoint.offset = received;
              checkpoint.hash = hash.clone();
            }
            const offset = received - start;
            const receipt = new Uint8Array(9);
            const view = new DataView(receipt.buffer);
            view.setUint8(0, 4);
            view.setUint32(1, Math.floor(offset / 2 ** 32));
            view.setUint32(5, offset);
            channel.send(receipt);
          }
          clearTimeout(deadline);
          deadline = setTimeout(failed, channelInactivityMs);
          return;
        }
        const view = new DataView(data);
        if (frame[0] !== 2 || frame.length !== manifestFrameSize || received !== manifest.size ||
            view.getUint32(1) * 2 ** 32 + view.getUint32(5) !== manifest.size - start ||
            bytesToHex(frame.subarray(9)) !== streamHash || bytesToHex(hash.digest()) !== expectedHash) {
          throw new Error("Workspace download checksum mismatch");
        }
        frame[0] = 3;
        channel.send(frame);
        verified = true;
        clearTimeout(deadline);
        // Native sends are queued on the bridge. Let the sender close after
        // observing its verified receipt, with a bound for lost close events.
        deadline = setTimeout(complete, 2_000);
      } catch (error) {
        fail(error);
      }
    }
    if (signal.aborted) {
      aborted();
      return;
    }
    signal.addEventListener("abort", aborted, { once: true });
    channel.addEventListener("message", onMessage);
    channel.addEventListener("close", closed);
    channel.addEventListener("error", failed);
  });
}
