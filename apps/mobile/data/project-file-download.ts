import {directoryTarget} from "@/data/project-directory";
import { Directory, File, FileMode, Paths } from "expo-file-system";
import { onlineManager } from "@tanstack/react-query";
import { cancelWorkspaceDownloadSession, isWorkspaceDownloadRevisionChanged, selectRegisteredDownloadRuntime, startWorkspaceDownloadLease, waitForWorkspacePeerConnectivity, WORKSPACE_DOWNLOAD_RECONNECT_MS, type WorkspaceDownloadOffer, type WorkspaceDownloadSource } from "@multica/core/api/workspace-download";
import { gatherPeerIce } from "@multica/core/platform/peer-ice";
import type { RuntimeDevice } from "@multica/core/types/agent";
import { api, ApiError } from "./api";
import { loadNativePeerConnection, type NativePeerConnection } from "./native-workspace-rtc";
import { WorkspaceDownloadSelectionChangedError, workspacePreviewDownloadScope, type ProjectDirectorySource, type WorkspacePreviewDownloadPin, type WorkspacePreviewSelection } from "./project-directory";
import { currentSessionEpoch, sessionEpochChanged, subscribeSessionEpoch } from "./session-epoch";
import { createNativeDownloadCheckpoint, receiveWorkspaceDownloadFrames, WorkspaceDownloadConnectionError } from "./workspace-download-receiver";
import { createRequestId } from "@/lib/request-id";

export const mobileWorkspaceDownloadLimit = 256 * 1024 * 1024;

export async function downloadProjectFile(source: ProjectDirectorySource, path: string, signal: AbortSignal,
  selection?: Omit<WorkspacePreviewSelection, "path">, pin?: WorkspacePreviewDownloadPin,
  runtimes?: readonly RuntimeDevice[]): Promise<string> {
  const epoch = currentSessionEpoch();
  const token = api.getToken();
  const current = () => !sessionEpochChanged(epoch) && api.getToken() === token;
  const lifetime = new AbortController();
  const authorization = new AbortController();
  const abort = () => lifetime.abort(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  const unsubscribe = subscribeSessionEpoch(() => {
    authorization.abort();
    lifetime.abort();
  });
  const stop = setTimeout(() => lifetime.abort(), 30 * 60_000);
  const active = lifetime.signal;
  const check = () => {
    if (!token || !current() || active.aborted) throw new Error("Workspace download authorization expired");
  };
  const cancellations: Promise<void>[] = [];
  let ownedFolder: Directory | undefined;
  let handle: ReturnType<File["open"]> | undefined;
  let completed = false;
  try {
    check();
    const Peer = await loadNativePeerConnection();
    if (!Peer) throw new Error("Native workspace downloads are unavailable");
    check();
    const runtimeId = selectRegisteredDownloadRuntime(source, runtimes, { item: !pin, revision: true }) ?? source.runtimeId;
    let item: { readonly fileId: string; readonly contentRevision?: string; readonly size?: number };
    if (pin) {
      if (pin.epoch !== epoch || pin.scope !== workspacePreviewDownloadScope(source) || pin.path !== path ||
          (selection?.fileId && pin.fileId !== selection.fileId) ||
          (selection?.directoryId && pin.directoryId !== selection.directoryId) ||
          (selection?.size !== undefined && pin.size !== selection.size)) {
        throw new WorkspaceDownloadSelectionChangedError();
      }
      item = pin;
    } else {
      const resolved = await api.resolveWorkspaceItem(source.workspaceId, {
        runtime_id: runtimeId,
        ...directoryTarget(source),
        path: source.rootPath,
        relative_path: path,
      }, active);
      if (resolved.directory || resolved.path !== path ||
          (selection?.fileId && resolved.file_id !== selection.fileId) ||
          (selection?.directoryId && resolved.directory_id !== selection.directoryId) ||
          (selection?.size !== undefined && resolved.size !== undefined && resolved.size !== selection.size)) {
        throw new WorkspaceDownloadSelectionChangedError();
      }
      item = { fileId: resolved.file_id, contentRevision: resolved.content_revision, size: resolved.size };
    }
    if (item.size !== undefined && item.size > mobileWorkspaceDownloadLimit) throw new Error("Unsupported workspace download");
    check();
    const transferSource: WorkspaceDownloadSource = {
      runtime_id: runtimeId,
      ...directoryTarget(source),
      path: source.rootPath,
      file_id: item.fileId,
      snapshot_id: item.contentRevision,
    };
    const folder = new Directory(Paths.cache, "workspace-downloads", createRequestId());
    const name = path.split("/").at(-1);
    if (!name) throw new Error("Invalid workspace download name");
    const staged = new File(folder, name === ".partial" ? ".receiving" : ".partial");
    const destination = new File(folder, name);
    const checkpoint = createNativeDownloadCheckpoint();
    let fingerprint: Pick<WorkspaceDownloadOffer, "sha256" | "size"> | undefined;
    const runAttempt = async (PeerConnection: typeof Peer) => {
      check();
      const attempt = new AbortController();
      const stopAttempt = () => attempt.abort(active.reason);
      active.addEventListener("abort", stopAttempt, { once: true });
      let peer: NativePeerConnection | undefined;
      let offer: WorkspaceDownloadOffer | undefined;
      let leaseDeadline: (() => number) | undefined;
      let received = false;
      try {
        const resume = checkpoint.offset && fingerprint ? { offset: checkpoint.offset, sha256: fingerprint.sha256 } : undefined;
        const confirmed = await api.signalWorkspaceDownload(source.workspaceId, { ...transferSource, action: "offer", ...(resume && { resume }) }, attempt.signal);
        offer = confirmed;
        check();
        if (item.contentRevision && item.contentRevision !== confirmed.content_revision) {
          if (confirmed.content_revision) throw new WorkspaceDownloadSelectionChangedError();
          throw new Error("Runtime did not confirm the file revision");
        }
        if (resume && confirmed.size !== fingerprint?.size) throw new WorkspaceDownloadSelectionChangedError();
        if (confirmed.size > mobileWorkspaceDownloadLimit || (item.size !== undefined && confirmed.size !== item.size)) {
          throw new Error("Invalid workspace download size");
        }
        if (confirmed.resumable) fingerprint = { size: confirmed.size, sha256: confirmed.sha256 };
        const deadline = Math.min(Date.now() + 20_000, Date.parse(confirmed.expires_at) - 3_000);
        if (deadline <= Date.now()) throw new Error("Workspace download offer expired");
        if (!handle) {
          folder.create({ intermediates: true });
          ownedFolder = folder;
          staged.create();
          handle = staged.open(FileMode.ReadWrite);
        }
        const writer = handle;
        if (resume) {
          writer.offset = resume.offset;
          if (writer.offset !== resume.offset) throw new Error("Workspace download staging offset is unavailable");
        }
        const connection = new PeerConnection({
          iceServers: confirmed.ice.ice_servers,
          iceTransportPolicy: confirmed.ice.ice_transport_policy,
        });
        peer = connection;
        const channel = connection.createDataChannel("workspace-transfer-v1", { id: 0, negotiated: true, ordered: true });
        connection.addEventListener("connectionstatechange", () => {
          if (connection.connectionState === "failed") attempt.abort(new WorkspaceDownloadConnectionError());
        });
        const answerPeer = async () => {
          await connection.setRemoteDescription(confirmed.sdp);
          await connection.setLocalDescription(await connection.createAnswer());
          await gatherPeerIce(connection, attempt.signal, { timeoutMs: deadline - Date.now() });
          check();
          if (attempt.signal.aborted) throw attempt.signal.reason;
          const sdp = connection.localDescription?.sdp;
          if (!sdp) throw new Error("Workspace download answer unavailable");
          await api.signalWorkspaceDownload(source.workspaceId, {
            ...transferSource, action: "answer", session_id: confirmed.session_id, sdp: { type: "answer", sdp },
          }, attempt.signal);
          leaseDeadline = startWorkspaceDownloadLease({
            expiresAt: confirmed.lease_expires_at,
            signal: attempt.signal,
            connectivity: onlineManager,
            renew: (leaseSignal) => {
              check();
              return api.signalWorkspaceDownload(source.workspaceId, { ...transferSource, action: "renew", session_id: confirmed.session_id }, leaseSignal);
            },
            httpStatus: (error) => error instanceof ApiError ? error.status : undefined,
            retryAfterMs: (error) => error instanceof ApiError ? error.retryAfterMs : undefined,
            failed: (error) => attempt.abort(error),
          });
        };
        await Promise.all([receiveWorkspaceDownloadFrames(channel, confirmed, (chunk) => {
          check();
          writer.writeBytes(chunk);
        }, attempt.signal, confirmed.resumable ? checkpoint : undefined), answerPeer()]);
        received = true;
      } finally {
        attempt.abort();
        active.removeEventListener("abort", stopAttempt);
        try {
          peer?.close();
        } finally {
          if (offer && !received) {
            const id = offer.session_id;
            cancellations.push(cancelWorkspaceDownloadSession({
              connectivity: onlineManager, deadline: leaseDeadline?.() ?? Date.parse(offer.lease_expires_at ?? offer.expires_at),
              signal: authorization.signal, isCurrent: current,
              cancel: () => api.signalWorkspaceDownload(source.workspaceId, { ...transferSource, action: "cancel", session_id: id }),
            }));
          }
        }
      }
    };
    try {
      await runAttempt(Peer);
    } catch (error) {
      if (!(error instanceof WorkspaceDownloadConnectionError) || !checkpoint.offset) throw error;
      const deadline = Date.now() + WORKSPACE_DOWNLOAD_RECONNECT_MS;
      await waitForWorkspacePeerConnectivity(onlineManager, deadline, active);
      check();
      if (Date.now() >= deadline || !onlineManager.isOnline()) throw error;
      await runAttempt(Peer);
    }
    check();
    handle?.close();
    handle = undefined;
    staged.moveSync(destination);
    completed = true;
    return destination.uri;
  } catch (error) {
    if (error instanceof ApiError && isWorkspaceDownloadRevisionChanged(error.status, error.body)) {
      throw new WorkspaceDownloadSelectionChangedError();
    }
    throw error;
  } finally {
    clearTimeout(stop);
    signal.removeEventListener("abort", abort);
    lifetime.abort();
    try {
      handle?.close();
    } finally {
      if (cancellations.length) void Promise.all(cancellations).finally(unsubscribe);
      else unsubscribe();
      if (!completed) ownedFolder?.delete();
    }
  }
}
