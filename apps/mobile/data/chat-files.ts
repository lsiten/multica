import { z } from "zod";
import type { ChatSessionFilesResponse } from "@multica/core/types";
import { relativeDirectoryPathSchema, type ProjectDirectorySource } from "@/data/project-directory";

export const chatFilesParamsSchema = z.object({
  workspace: z.string().min(1),
  sessionId: z.string().uuid(),
  projectId: z.string().uuid().optional(),
  resourceId: z.string().uuid().optional(),
  relativePath: relativeDirectoryPathSchema.default(""),
  view: z.literal("source-control").optional(),
});

export type ChatFilesScope = {
  readonly workspaceId: string;
  readonly workspaceSlug: string;
  readonly userId: string;
  readonly sessionId: string;
  readonly projectId?: string;
};

export function selectableChatProjects(scope: ChatFilesScope, files: ChatSessionFilesResponse) {
  if (files.workspace_id !== scope.workspaceId) return [];
  return (files.projects ?? []).filter((project) =>
    project.workspace_id === scope.workspaceId &&
    project.selectable !== false &&
    project.role !== "unavailable",
  );
}

export function selectedChatProject(scope: ChatFilesScope, files: ChatSessionFilesResponse) {
  if (
    files.selection_required ||
    !files.selected_project_id ||
    (scope.projectId && files.selected_project_id !== scope.projectId)
  ) return undefined;
  return selectableChatProjects(scope, files).find(({ id }) => id === files.selected_project_id);
}

export function chatDirectorySource(
  scope: ChatFilesScope,
  files: ChatSessionFilesResponse,
  resourceId: string,
): ProjectDirectorySource | undefined {
  const project = selectedChatProject(scope, files);
  if (!project) return undefined;
  const directory = files.directories?.find((row) => row.project_resource_id === resourceId);
  if (!directory?.runtime_id) return undefined;
  return {
    workspaceId: scope.workspaceId,
    workspaceSlug: scope.workspaceSlug,
    userId: scope.userId,
    chatSessionId: scope.sessionId,
    projectId: project.id,
    resourceId,
    runtimeId: directory.runtime_id,
    rootPath: directory.path,
  };
}
