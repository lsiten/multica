import { File, Paths } from "expo-file-system";
import { createRequestId } from "@/lib/request-id";
import { api } from "./api";
import { currentSessionEpoch, sessionEpochChanged, subscribeSessionEpoch } from "./session-epoch";
import { useWorkspaceStore } from "./workspace-store";

export async function shareArtifact(
  ws: string,
  artifact: { id: string; filename: string },
  signal: AbortSignal,
) {
  const epoch = currentSessionEpoch();
  const request = new AbortController();
  const abort = () => request.abort();
  signal.addEventListener("abort", abort, { once: true });
  const unsubscribe = subscribeSessionEpoch(abort);
  const current = () =>
    !signal.aborted && !sessionEpochChanged(epoch) && useWorkspaceStore.getState().currentWorkspaceId === ws;
  const name = artifact.filename.replace(/[^\p{L}\p{N}_. -]/gu, "_").slice(-100);
  const file = new File(Paths.cache, "artifact-" + createRequestId() + "-" + name);
  try {
    if (!current()) return;
    const bytes = await api.downloadArtifact(ws, artifact.id, request.signal);
    const { shareAsync } = await import("expo-sharing");
    if (!current()) return;
    file.create();
    await file.write(bytes);
    if (current()) await shareAsync(file.uri, { dialogTitle: artifact.filename });
  } finally {
    unsubscribe();
    signal.removeEventListener("abort", abort);
    if (file.exists) file.delete();
  }
}
