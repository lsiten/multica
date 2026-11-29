import { useQuery } from "@tanstack/react-query";
import { getApi } from "@multica/core/api";
import { workspaceContentRevisionSchema } from "@multica/core/api/workspace-item";
import { useAuthStore } from "@multica/core/auth";
import type { PagedReviewInput } from "@multica/core/types/local-review-pages";
import { requestReviewPage } from "../../platform/local-review-pages";
import { MAX_DOWNLOAD_BYTES, receiveWorkspaceDownload, WorkspaceDownloadError } from "../../platform/workspace-download";

type WorkspaceFilePage = Exclude<Extract<Awaited<ReturnType<typeof requestReviewPage>>, { content: object }>, { version_id: string }>;

class WorkspaceFullContentError extends Error {
  readonly name = "WorkspaceFullContentError";
}

async function readFullTextFromPeer(request: PagedReviewInput, preview: WorkspaceFilePage, signal: AbortSignal) {
  const revision = workspaceContentRevisionSchema.safeParse(preview.content_revision);
  if (!revision.success || !request.runtime_id || !preview.file_id || !preview.directory_id || preview.file_identity_ambiguous ||
      (request.file_id ? request.file_id !== preview.file_id : request.relative_path !== preview.path) ||
      (request.task_id && request.project_resource_id)) {
    throw new WorkspaceFullContentError("A stable workspace file identity is required for full content");
  }
  const identity = { runtime_id: request.runtime_id, file_id: preview.file_id, snapshot_id: revision.data, path: request.path };
  const source = request.project_resource_id ? { ...identity, project_resource_id: request.project_resource_id }
    : request.task_id ? { ...identity, task_id: request.task_id } : null;
  if (!source) throw new WorkspaceFullContentError("A scoped workspace file is required for full content");
  if (preview.content.size > MAX_DOWNLOAD_BYTES) throw new WorkspaceDownloadError("too_large");

  const client = getApi();
  const account = useAuthStore.getState().user?.id;
  if (!account) throw new WorkspaceFullContentError("An authenticated session is required for full content");
  const binding = client.bindWorkspaceReviewPeerSession();
  const active = AbortSignal.any([signal, binding.signal]);
  const checkSession = () => {
    active.throwIfAborted();
    if (!binding.isCurrent() || useAuthStore.getState().user?.id !== account) {
      throw new DOMException("The full workspace file belongs to a previous session", "AbortError");
    }
  };
  const blob = await receiveWorkspaceDownload(request.workspace_id, source, active);
  checkSession();
  if (blob.size !== preview.content.size) throw new WorkspaceFullContentError("Workspace file size changed during full-content read");
  const bytes = await blob.arrayBuffer();
  checkSession();

  // Preserve the BOM in the editor text.
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  if (bytes.byteLength !== preview.content.size || !text.startsWith(preview.content.text)) {
    throw new WorkspaceFullContentError("Workspace file preview changed during full-content read");
  }
  return text;
}

export function useWorkspaceFileFullContent(
  key: readonly unknown[],
  request: PagedReviewInput | null,
  preview: WorkspaceFilePage | null,
  peerRuntimeId: string | undefined,
) {
  return useQuery({
    queryKey: ["chat-workspace-file-full-content", ...key, preview?.content_revision, peerRuntimeId],
    enabled: false,
    retry: false,
    gcTime: 0,
    queryFn: async ({ signal }) => {
      if (!request || !preview?.content_revision || !preview.content.has_more) {
        throw new WorkspaceFullContentError("A revisioned workspace file preview is required");
      }
      if (peerRuntimeId) return readFullTextFromPeer({ ...request, runtime_id: peerRuntimeId }, preview, signal);
      const chunks = [preview.content.text];
      let offset = preview.content.next_offset;
      for (;;) {
        signal.throwIfAborted();
        const page = await requestReviewPage({ ...request, offset, snapshot_id: preview.content_revision }, signal);
        signal.throwIfAborted();
        if (!("content" in page) || "version_id" in page ||
          page.content_revision !== preview.content_revision || page.file_identity_ambiguous ||
          page.file_id !== preview.file_id || page.directory_id !== preview.directory_id ||
          (!preview.file_id && page.path !== preview.path) ||
          page.content.size !== preview.content.size || page.content.next_offset <= offset || chunks.length >= 1024) {
          throw new WorkspaceFullContentError("Workspace file changed during full-content read");
        }
        chunks.push(page.content.text);
        if (!page.content.has_more) return chunks.join("");
        offset = page.content.next_offset;
      }
    },
  });
}
