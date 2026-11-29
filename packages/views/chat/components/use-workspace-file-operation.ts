import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ApiError } from "@multica/core/api";
import { workspaceFileOperationRejectionSchema } from "@multica/core/types/workspace-file-operation";
import { useWorkspaceFileOperationStore, workspaceFileOperationScope, type PendingWorkspaceFileOperation } from "@multica/core/chat";
import { refreshWorkspaceDirectoryChanges } from "./workspace-directory-changes";
import { requestReviewPage } from "../../platform/local-review-pages";

export function isWorkspaceFileDestinationConflict(error: Error | null): boolean {
  if (!(error instanceof ApiError) || error.status !== 409) return false;
  const refusal = workspaceFileOperationRejectionSchema.safeParse(error.body);
  return refusal.success && refusal.data.code === "workspace_file_operation_rejected" && refusal.data.reason === "destination_exists";
}

export function useWorkspaceFileOperation() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (pending: PendingWorkspaceFileOperation) => {
      const scope = workspaceFileOperationScope(pending.context);
      try {
        const result = await requestReviewPage({ ...pending.context, action: "file_operation", command_id: pending.commandId, file_operation: pending.operation });
        if (!("kind" in result) || result.kind !== "file_operation") throw new Error("File operation receipt expected");
        useWorkspaceFileOperationStore.getState().settle(scope, pending.commandId);
        return result;
      } catch (error) {
        if (error instanceof ApiError && workspaceFileOperationRejectionSchema.safeParse(error.body).success) {
          useWorkspaceFileOperationStore.getState().settle(scope, pending.commandId);
        }
        throw error;
      }
    },
    retry: false,
    onSettled: (_result, _error, pending) => {
      const { context, operation } = pending;
      const paths = operation.kind === "move" ? [operation.path, operation.destination] : [operation.path];
      void refreshWorkspaceDirectoryChanges(client, context.workspace_id, [{ ...context, paths }]);
    },
  });
}
