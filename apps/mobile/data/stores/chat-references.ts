import { create } from "zustand";
import { ChatReferenceSchema, type ChatReference } from "@multica/core/chat/document-reference";
import {
  workspacePreviewDownloadScope,
  type ProjectDirectorySource,
  type WorkspacePreviewDownloadPin,
} from "@/data/project-directory";
import { currentSessionEpoch, sessionEpochChanged, subscribeSessionEpoch } from "@/data/session-epoch";
import type { WorkspaceItem } from "@multica/core/api/workspace-item";

export type QuotedFile =
  | { recovered: true; reference: ChatReference; key: string; epoch: number }
  | {
      source: ProjectDirectorySource;
      pin: WorkspacePreviewDownloadPin;
      reference: ChatReference;
    };
export const quoteKey = (account: string | undefined, workspace: string | null, session: string | null) =>
  JSON.stringify([account, workspace, session]);

export const useChatReferences = create<{ drafts: Record<string, QuotedFile[]> }>(() => ({ drafts: {} }));
subscribeSessionEpoch(() => useChatReferences.setState({ drafts: {} }));

export function quoteFile(
  source: ProjectDirectorySource,
  pin: WorkspacePreviewDownloadPin,
  text: string,
  partial: boolean,
) {
  if (
    !source.chatSessionId ||
    sessionEpochChanged(pin.epoch) ||
    !text.trim() ||
    pin.scope !== workspacePreviewDownloadScope(source)
  )
    return false;
  const key = quoteKey(source.userId, source.workspaceId, source.chatSessionId);
  const id = JSON.stringify([source.taskId ? "task:" + source.taskId : source.resourceId, pin.fileId]);
  const parsed = ChatReferenceSchema.safeParse({
    id,
    label: pin.path,
    content: text,
    source: {
      state: "saved",
      extent: partial ? "selection" : "document",
      workspaceId: source.workspaceId,
      contentRevision: pin.contentRevision,
      resource: {
        kind: "workspace_file",
        id: pin.fileId,
        sessionId: source.chatSessionId,
        projectId: source.projectId,
        runtimeId: source.runtimeId,
        taskId: source.taskId,
        projectResourceId: source.resourceId,
        workDir: source.rootPath,
        relativePath: pin.path,
        fileId: pin.fileId,
        directoryId: pin.directoryId,
      },
    },
  });
  if (!parsed.success) return false;
  useChatReferences.setState(({ drafts }) => ({
    drafts: {
      ...drafts,
      [key]: [
        ...(drafts[key] ?? []).filter((file) => file.reference.id !== id),
        { source, pin, reference: parsed.data },
      ],
    },
  }));
  return true;
}

export function removeQuotes(key: string, sent: readonly QuotedFile[]) {
  useChatReferences.setState(({ drafts }) => {
    const remaining = (drafts[key] ?? []).filter((file) => !sent.includes(file));
    const next = { ...drafts };
    if (remaining.length) next[key] = remaining;
    else delete next[key];
    return { drafts: next };
  });
}

export async function validateQuotes(
  key: string,
  files: readonly QuotedFile[],
  resolve: (source: ProjectDirectorySource, path: string, signal: AbortSignal) => Promise<WorkspaceItem>,
  signal: AbortSignal,
  validateRecovered?: (reference: ChatReference, signal: AbortSignal) => Promise<boolean>,
) {
  for (const entry of files) {
    if ("recovered" in entry) {
      if (
        !validateRecovered ||
        entry.key !== key ||
        sessionEpochChanged(entry.epoch) ||
        signal.aborted ||
        !(await validateRecovered(entry.reference, signal))
      )
        return false;
      continue;
    }
    const { source, pin } = entry;
    if (
      signal.aborted ||
      sessionEpochChanged(pin.epoch) ||
      key !== quoteKey(source.userId, source.workspaceId, source.chatSessionId ?? null)
    )
      return false;
    const current = await resolve(source, pin.path, signal);
    if (
      current.directory ||
      current.path !== pin.path ||
      current.file_id !== pin.fileId ||
      current.content_revision !== pin.contentRevision ||
      (pin.directoryId && current.directory_id !== pin.directoryId)
    )
      return false;
  }
  return (
    !signal.aborted &&
    files.every((entry) => !sessionEpochChanged("recovered" in entry ? entry.epoch : entry.pin.epoch))
  );
}

export function restoreChatReferences(key: string, items: readonly ChatReference[]) {
  if (!items.length) return;
  const epoch = currentSessionEpoch();
  useChatReferences.setState((state) => ({
    drafts: {
      ...state.drafts,
      [key]: [
        ...(state.drafts[key] ?? []),
        ...items.map((reference) => ({ recovered: true as const, key, reference, epoch })),
      ],
    },
  }));
}
