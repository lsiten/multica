import { api } from "@multica/core/api";
import type { ChatReference } from "@multica/core/chat";

/** Recheck the referenced identity, never replace the user's quoted text. */
export async function validateChatReference(
  workspaceId: string,
  reference: ChatReference,
  signal: AbortSignal,
) {
  const { source, messageSource } = reference;
  if (messageSource) {
    return !source && messageSource.workspaceId === workspaceId && api.validateMessageSource(workspaceId, messageSource, signal);
  }
  if (!source) return true;
  if (source.workspaceId !== workspaceId) return false;
  const resource = source.resource;
  if (resource.kind === "workspace_file") {
    if (
      !resource.runtimeId ||
      !resource.relativePath ||
      !resource.workDir ||
      (!resource.fileId && !source.contentRevision)
    )
      return false;
    const item = await api.resolveWorkspaceItem(
      workspaceId,
      {
        runtime_id: resource.runtimeId,
        task_id: resource.taskId,
        project_resource_id: resource.projectResourceId,
        path: resource.workDir,
        relative_path: resource.relativePath,
      },
      signal,
    );
    return (
      !item.directory &&
      item.path === resource.relativePath &&
      (!resource.fileId || item.file_id === resource.fileId) &&
      (!resource.directoryId || item.directory_id === resource.directoryId) &&
      (!source.contentRevision || item.content_revision === source.contentRevision)
    );
  }
  if (source.revision) {
    const version =
      resource.kind === "issue"
        ? await api.getIssueContentVersion(resource.id, source.revision, signal)
        : await api.getAttachmentContentVersion(resource.id, source.revision, signal);
    return (
      version.owner_id === resource.id &&
      version.owner_type === resource.kind &&
      version.revision === source.revision
    );
  }
  if (resource.kind === "issue") {
    const issue = await api.getIssue(resource.id, { signal });
    return issue.id === resource.id && issue.workspace_id === workspaceId;
  }
  return (await api.getAttachment(resource.id, { workspaceId })).id === resource.id;
}
