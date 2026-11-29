import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { ApiError, getApi } from "@multica/core/api";
import { cancelWorkspaceDownloadSession, isWorkspaceDownloadRevisionChanged, startWorkspaceDownloadLease, waitForWorkspacePeerConnectivity, WORKSPACE_DOWNLOAD_RECONNECT_MS, WORKSPACE_DOWNLOAD_WINDOW_BYTES, WorkspaceDownloadLeaseExpired, type WorkspaceDownloadOffer, type WorkspaceDownloadSource } from "@multica/core/api/workspace-download";
import { useAuthStore } from "@multica/core/auth";
import { gatherPeerIce } from "@multica/core/platform/peer-ice";
import { onlineManager } from "@tanstack/react-query";

export const MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024;
const MAX_DATA_FRAME = 32 * 1024;
const MANIFEST_FRAME_SIZE = 41;
const DATA_IDLE_TIMEOUT = 35_000;
const TRANSFER_TIMEOUT = 30 * 60 * 1000;

export class WorkspaceDownloadError extends Error {
  readonly name = "WorkspaceDownloadError";

  constructor(readonly reason: "unavailable" | "revision_changed" | "too_large" | "integrity" | "connection", cause?: unknown) {
    super(reason, { cause });
  }
}

type WritableDownload = {
  readonly write: (bytes: Uint8Array<ArrayBuffer>) => Promise<void>;
  readonly close: () => Promise<void>;
  readonly abort: () => Promise<void>;
};

type DownloadCheckpoint = {
  fingerprint?: Pick<WorkspaceDownloadOffer, "size" | "sha256">;
  bytes?: Uint8Array<ArrayBuffer>;
  offset: number;
  hash: ReturnType<typeof sha256.create>;
  writing: boolean;
  finalizing: boolean;
};

function receive(
  channel: RTCDataChannel,
  manifest: WorkspaceDownloadOffer,
  signal: AbortSignal,
  writable?: WritableDownload,
  checkpoint?: DownloadCheckpoint,
): Promise<Blob | undefined> {
  const windowWriter = manifest.windowed ? writable : undefined;
  const start = manifest.resume?.offset ?? 0;
  const streamSize = manifest.size - start;
  const bytes = checkpoint?.bytes ?? new Uint8Array(windowWriter ? Math.min(streamSize, WORKSPACE_DOWNLOAD_WINDOW_BYTES) : streamSize);
  if (checkpoint && !writable) checkpoint.bytes = bytes;
  const hash = checkpoint?.hash.clone() ?? sha256.create();
  const streamHash = manifest.resume?.suffix_sha256.toLowerCase() ?? manifest.sha256.toLowerCase();
  const expectedHash = manifest.sha256.toLowerCase();
  let received = start;
  let buffered = 0;
  let writing = false;
  let finished = false;
  let settled = false;
  let verified = false;
  let blob: Blob | undefined;

  return new Promise((resolve, reject) => {
    let deadline = setTimeout(failed, DATA_IDLE_TIMEOUT);
    function cleanup() {
      settled = true;
      clearTimeout(deadline);
      signal.removeEventListener("abort", aborted);
      channel.removeEventListener("open", opened);
      channel.removeEventListener("close", closed);
      channel.removeEventListener("error", failed);
      channel.removeEventListener("message", message);
      channel.removeEventListener("bufferedamountlow", drained);
    }
    function rejectTransfer(error: unknown) {
      cleanup();
      reject(error);
    }
    function failed() {
      rejectTransfer(new WorkspaceDownloadError("connection"));
    }
    function invalid() {
      rejectTransfer(new WorkspaceDownloadError("integrity"));
    }
    function aborted() {
      rejectTransfer(signal.reason);
    }
    function resetDeadline(timeout: number) {
      clearTimeout(deadline);
      deadline = setTimeout(failed, timeout);
    }
    function opened() {
      resetDeadline(DATA_IDLE_TIMEOUT);
    }
    function closed() {
      if (verified && channel.bufferedAmount === 0) drained();
      else failed();
    }
    function drained() {
      if (!verified || channel.bufferedAmount !== 0) return;
      cleanup();
      resolve(blob);
    }
    async function flushWindow(writer: WritableDownload) {
      if (checkpoint) checkpoint.writing = true;
      await writer.write(bytes.subarray(0, buffered));
      signal.throwIfAborted();
      if (settled) return;
      buffered = 0;
      writing = false;
      acknowledgeWindow();
    }
    function acknowledgeWindow() {
      if (checkpoint) {
        checkpoint.offset = received;
        checkpoint.hash = hash.clone();
        checkpoint.writing = false;
      }
      const ack = new DataView(new ArrayBuffer(9));
      ack.setUint8(0, 4);
      ack.setBigUint64(1, BigInt(received - start));
      try {
        channel.send(ack.buffer);
      } catch (error) {
        rejectTransfer(new WorkspaceDownloadError("connection", error));
        return;
      }
      resetDeadline(DATA_IDLE_TIMEOUT);
    }
    async function finish(frame: Uint8Array<ArrayBuffer>) {
      if (bytesToHex(hash.digest()) !== expectedHash) {
        invalid();
        return;
      }
      if (writable) {
        if (checkpoint) checkpoint.finalizing = true;
        if (buffered > 0) await writable.write(bytes.subarray(0, buffered));
      } else {
        blob = new Blob([bytes], { type: "application/octet-stream" });
      }
      signal.throwIfAborted();
      if (settled) return;
      frame[0] = 3;
      verified = true;
      channel.bufferedAmountLowThreshold = 0;
      channel.addEventListener("bufferedamountlow", drained);
      // Chromium can drain its queue without reporting remote SCTP closure.
      resetDeadline(10_000);
      channel.send(frame);
      drained();
    }
    function message(event: MessageEvent<unknown>) {
      if (finished || writing || !(event.data instanceof ArrayBuffer) || event.data.byteLength > MAX_DATA_FRAME) {
        invalid();
        return;
      }
      const frame = new Uint8Array(event.data);
      const chunkLength = frame.length - 1;
      const available = manifest.windowed ? WORKSPACE_DOWNLOAD_WINDOW_BYTES - received % WORKSPACE_DOWNLOAD_WINDOW_BYTES : manifest.size - received;
      if (frame[0] === 1 && chunkLength > 0 && received + chunkLength <= manifest.size &&
          chunkLength <= available) {
        const chunk = frame.subarray(1);
        bytes.set(chunk, windowWriter ? buffered : received);
        hash.update(chunk);
        received += chunkLength;
        buffered += chunkLength;
        resetDeadline(DATA_IDLE_TIMEOUT);
        if (manifest.windowed && chunkLength === available && received < manifest.size) {
          if (windowWriter) {
            writing = true;
            void flushWindow(windowWriter).catch(rejectTransfer);
          } else acknowledgeWindow();
        }
        return;
      }
      if (frame[0] !== 2 || frame.length !== MANIFEST_FRAME_SIZE ||
          received !== manifest.size ||
          new DataView(frame.buffer).getBigUint64(1) !== BigInt(streamSize) ||
          bytesToHex(frame.subarray(9)) !== streamHash) {
        invalid();
        return;
      }
      finished = true;
      resetDeadline(DATA_IDLE_TIMEOUT);
      void finish(frame).catch(rejectTransfer);
    }
    channel.addEventListener("open", opened, { once: true });
    channel.addEventListener("close", closed);
    channel.addEventListener("error", failed);
    channel.addEventListener("message", message);
    signal.addEventListener("abort", aborted, { once: true });
    if (signal.aborted) aborted();
  });
}

async function transferWorkspaceDownload(
  workspaceId: string,
  source: WorkspaceDownloadSource,
  signal: AbortSignal,
  writable?: WritableDownload,
  checkpoint?: DownloadCheckpoint,
): Promise<Blob | undefined> {
  if (typeof RTCPeerConnection === "undefined") throw new WorkspaceDownloadError("unavailable");
  const client = getApi();
  const accountId = useAuthStore.getState().user?.id;
  const binding = client.bindWorkspaceReviewPeerSession();
  const sameAccount = () => getApi() === client && binding.isCurrent() && useAuthStore.getState().user?.id === accountId;
  const lifetime = new AbortController();
  const active = AbortSignal.any([signal, binding.signal, lifetime.signal, AbortSignal.timeout(TRANSFER_TIMEOUT)]);
  let peer: RTCPeerConnection | undefined;
  let session: { id: string; expiresAt: number } | undefined;
  let leaseDeadline: (() => number) | undefined;
  let completed = false;
  try {
    active.throwIfAborted();
    const fingerprint = checkpoint?.fingerprint;
    const resume = checkpoint?.offset && fingerprint ? { offset: checkpoint.offset, sha256: fingerprint.sha256 } : undefined;
    const offer = await client.signalWorkspaceDownload(workspaceId, { ...source, action: "offer", ...(resume && { resume }) }, active, { windowed: true });
    session = { id: offer.session_id, expiresAt: Date.parse(offer.lease_expires_at ?? offer.expires_at) };
    active.throwIfAborted();
    if (!sameAccount()) throw new WorkspaceDownloadError("unavailable");
    if (source.snapshot_id && source.snapshot_id !== offer.content_revision) {
      throw new WorkspaceDownloadError(offer.content_revision ? "revision_changed" : "unavailable");
    }
    if (resume && offer.size !== fingerprint?.size) throw new WorkspaceDownloadError("revision_changed");
    if (checkpoint && offer.resumable) checkpoint.fingerprint = { size: offer.size, sha256: offer.sha256 };
    if (offer.size > MAX_DOWNLOAD_BYTES && !(writable && offer.windowed)) throw new WorkspaceDownloadError("too_large");
    const negotiationTime = Math.min(20_000, Date.parse(offer.expires_at) - Date.now() - 3_000);
    if (negotiationTime <= 0) throw new WorkspaceDownloadError("connection");
    const negotiation = AbortSignal.any([active, AbortSignal.timeout(negotiationTime)]);
    const connection = new RTCPeerConnection({
      iceServers: offer.ice.ice_servers,
      iceTransportPolicy: offer.ice.ice_transport_policy,
    });
    peer = connection;
    const channel = connection.createDataChannel("workspace-transfer-v1", { id: 0, negotiated: true, ordered: true });
    channel.binaryType = "arraybuffer";
    connection.onconnectionstatechange = () => {
      if (connection.connectionState === "failed") lifetime.abort(new WorkspaceDownloadError("connection"));
    };
    const answerSession = async () => {
      await connection.setRemoteDescription(offer.sdp);
      const answer = await connection.createAnswer();
      await connection.setLocalDescription(answer);
      await gatherPeerIce(connection, negotiation);
      negotiation.throwIfAborted();
      if (!sameAccount()) throw new WorkspaceDownloadError("unavailable");
      const sdp = connection.localDescription?.sdp;
      if (!sdp) throw new WorkspaceDownloadError("connection");
      await client.signalWorkspaceDownload(workspaceId, { ...source, action: "answer", session_id: offer.session_id, sdp: { type: "answer", sdp } }, active);
      leaseDeadline = startWorkspaceDownloadLease({
        expiresAt: offer.lease_expires_at,
        signal: active,
        connectivity: onlineManager,
        renew: (leaseSignal) => {
          if (!sameAccount()) throw new WorkspaceDownloadError("unavailable");
          return client.signalWorkspaceDownload(workspaceId, { ...source, action: "renew", session_id: offer.session_id }, leaseSignal);
        },
        httpStatus: (error) => error instanceof ApiError ? error.status : undefined,
        retryAfterMs: (error) => error instanceof ApiError ? error.retryAfterMs : undefined,
        failed: (error) => lifetime.abort(error instanceof Error ? error : new WorkspaceDownloadError("connection")),
      });
    };
    const [blob] = await Promise.all([receive(channel, offer, active, writable, offer.resumable ? checkpoint : undefined), answerSession()]);
    active.throwIfAborted();
    if (!sameAccount()) throw new WorkspaceDownloadError("unavailable");
    if (writable) await writable.close();
    completed = true;
    return blob;
  } catch (error) {
    if (error instanceof WorkspaceDownloadLeaseExpired) throw new WorkspaceDownloadError("connection", error);
    if (error instanceof ApiError && isWorkspaceDownloadRevisionChanged(error.status, error.body)) {
      throw new WorkspaceDownloadError("revision_changed");
    }
    if (error instanceof ApiError && [401, 403, 404, 409, 501].includes(error.status)) {
      throw new WorkspaceDownloadError("unavailable");
    }
    throw error;
  } finally {
    lifetime.abort();
    peer?.close();
    if (session && !completed) {
      const { id, expiresAt } = session;
      void cancelWorkspaceDownloadSession({
        connectivity: onlineManager, deadline: leaseDeadline?.() ?? expiresAt,
        signal: binding.signal, isCurrent: sameAccount,
        cancel: () => client.signalWorkspaceDownload(workspaceId, { ...source, action: "cancel", session_id: id }),
      });
    }
  }
}

export async function receiveWorkspaceDownload(
  workspaceId: string,
  source: WorkspaceDownloadSource,
  signal: AbortSignal,
): Promise<Blob> {
  const blob = await downloadWithResume(workspaceId, source, signal);
  if (!blob) throw new WorkspaceDownloadError("connection");
  return blob;
}

export async function saveWorkspaceDownload(
  workspaceId: string,
  source: WorkspaceDownloadSource,
  destination: { readonly createWritable: () => Promise<WritableDownload> },
  signal: AbortSignal,
): Promise<void> {
  await downloadWithResume(workspaceId, source, signal, destination);
}

async function downloadWithResume(
  workspaceId: string,
  source: WorkspaceDownloadSource,
  signal: AbortSignal,
  destination?: { readonly createWritable: () => Promise<WritableDownload> },
): Promise<Blob | undefined> {
  signal.throwIfAborted();
  const client = getApi();
  const accountId = useAuthStore.getState().user?.id;
  const binding = client.bindWorkspaceReviewPeerSession();
  const active = AbortSignal.any([signal, binding.signal, AbortSignal.timeout(TRANSFER_TIMEOUT)]);
  const writable = await destination?.createWritable();
  const checkpoint: DownloadCheckpoint = { offset: 0, hash: sha256.create(), writing: false, finalizing: false };
  const isCurrent = () => getApi() === client && binding.isCurrent() && useAuthStore.getState().user?.id === accountId;
  try {
    if (!isCurrent()) throw new WorkspaceDownloadError("unavailable");
    try {
      return await transferWorkspaceDownload(workspaceId, source, active, writable, checkpoint);
    } catch (error) {
      if (!(error instanceof WorkspaceDownloadError) || error.reason !== "connection" || error.cause instanceof WorkspaceDownloadLeaseExpired ||
          !checkpoint.offset || checkpoint.writing || checkpoint.finalizing) throw error;
      const deadline = Date.now() + WORKSPACE_DOWNLOAD_RECONNECT_MS;
      await waitForWorkspacePeerConnectivity(onlineManager, deadline, active);
      active.throwIfAborted();
      if (Date.now() >= deadline || !onlineManager.isOnline() || !isCurrent()) throw error;
      return await transferWorkspaceDownload(workspaceId, source, active, writable, checkpoint);
    }
  } catch (error) {
    // Closing publishes the staged file. Abort preserves existing contents.
    await writable?.abort().catch(() => undefined);
    throw error;
  }
}
