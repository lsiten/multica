import { useState } from "react";
import { Alert, View } from "react-native";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { workspaceOperationPathSchema, type WorkspaceFileOperation } from "@multica/core/types/workspace-file-operation";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import {
  canRetryProjectFileOperation, executeProjectFileOperation, pendingProjectFileOperationOptions, projectFileCapabilitiesOptions,
} from "@/data/project-file-operation";
import type { ProjectDirectorySource } from "@/data/project-directory";
import { runtimeListOptions } from "@/data/queries/runtimes";
import type { HandoffSelection } from "@/data/project-handoff";
import { findUnfinishedProjectHandoff, useProjectHandoffAttempts } from "@/data/project-handoff-attempt";
import { useT } from "@/lib/i18n";
import { ProjectDirectoryStatus } from "./project-directory-status";
import { ProjectDirectoryTrash } from "./project-directory-trash";
import { ProjectFileOperationModal, type ProjectPathAction } from "./project-file-operation-modal";
import { ProjectFileActionMenu } from "./project-file-action-menu";
import { ProjectHandoffModal } from "./project-handoff-modal";

type Entry = {
  readonly path: string;
  readonly directory: boolean;
  readonly file_id?: string;
  readonly size: number;
  readonly directoryId?: string;
  readonly metadataOnly?: true;
};

export function useProjectFileOperations(source: ProjectDirectorySource, folder: string, metadataSupportsWrites: boolean) {
  const { t } = useT("projects");
  const client = useQueryClient();
  const [pathAction, setPathAction] = useState<ProjectPathAction | null>(null);
  const [trashOpen, setTrashOpen] = useState(false);
  const [handoff, setHandoff] = useState<HandoffSelection | null>(null);
  const unfinished = useProjectHandoffAttempts((attempts) => findUnfinishedProjectHandoff(attempts, source));
  const capabilities = useQuery({ ...projectFileCapabilitiesOptions(source), enabled: metadataSupportsWrites });
  const pending = useQuery(pendingProjectFileOperationOptions(source));
  const { data: runtimes } = useQuery({ ...runtimeListOptions(source.workspaceId), enabled: false });
  const mutation = useMutation({
    mutationFn: (operation?: WorkspaceFileOperation) => executeProjectFileOperation(client, source, operation),
    retry: false,
    networkMode: "always",
  });
  const available = metadataSupportsWrites && capabilities.isSuccess && !capabilities.isPaused &&
    capabilities.data?.workspace_file_operations_supported === true &&
    capabilities.data.workspace_file_selection_supported === true;
  const canManage = available && pending.isSuccess && !pending.data && !mutation.isPending;
  const submit = (operation: WorkspaceFileOperation) => { mutation.mutate(operation); };
  const retryAllowed = !!pending.data && canRetryProjectFileOperation(pending.data, source, runtimes);
  const outcome = mutation.data;

  const toolbar = mutation.isPending
    ? <ProjectDirectoryStatus loading />
    : pending.data
      ? <ProjectDirectoryStatus
          message={t(retryAllowed ? "file_operations.unconfirmed" : "file_operations.source_changed")}
          onRetry={retryAllowed ? () => mutation.mutate(undefined) : undefined}
        />
      : available && pending.isError
        ? <ProjectDirectoryStatus message={t("file_operations.storage_failed")} onRetry={() => void pending.refetch()} />
        : (
          <>
            {outcome === "rejected" && <ProjectDirectoryStatus message={t("file_operations.rejected")} />}
            {outcome === "destination_exists" && <ProjectDirectoryStatus message={t("handoff.destination_exists")} />}
            {outcome === "restore_path_occupied" && <ProjectDirectoryStatus message={t("file_operations.restore_path_occupied")} />}
            {outcome === "storage_failed" && <ProjectDirectoryStatus message={t("file_operations.storage_failed")} />}
            {canManage && (
              <View className="flex-row flex-wrap gap-2 border-b border-border px-4 py-2">
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button variant="outline"><Text>{t("file_operations.new")}</Text></Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent>
                    <DropdownMenuItem onPress={() => setPathAction({ kind: "create_file" })}>
                      <Text>{t("file_operations.new_file")}</Text>
                    </DropdownMenuItem>
                    <DropdownMenuItem onPress={() => setPathAction({ kind: "create_directory" })}>
                      <Text>{t("file_operations.new_folder")}</Text>
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
                <Button variant="ghost" onPress={() => setTrashOpen(true)}><Text>{t("file_operations.trash")}</Text></Button>
              </View>
            )}
          </>
        );

  const rowActions = ({ path, directory, file_id, size, directoryId, metadataOnly }: Entry) => {
    if ((!file_id && !metadataOnly) || !workspaceOperationPathSchema.safeParse(path).success) return null;
    return (
      <ProjectFileActionMenu file={{ source, path, directory, fileId: file_id, size, directoryId, metadataOnly }}
        canManage={canManage} onHandoff={setHandoff}>
        {(fileId) => canManage && <>
          <DropdownMenuItem onPress={() => setPathAction({ kind: "move", path, fileId })}>
            <Text>{t("file_operations.move")}</Text>
          </DropdownMenuItem>
          <DropdownMenuItem onPress={() => Alert.alert(t("file_operations.trash_confirm"), path, [
            { text: t("common:actions.cancel"), style: "cancel" },
            { text: t("file_operations.trash_item"), style: "destructive", onPress: () => submit({ kind: "trash", path, expected_file_id: fileId }) },
          ])}>
            <Text>{t("file_operations.trash_item")}</Text>
          </DropdownMenuItem>
        </>}
      </ProjectFileActionMenu>
    );
  };

  const dialogs = (
    <>
      {canManage && pathAction && (
        <ProjectFileOperationModal
          action={pathAction}
          folder={folder}
          onClose={() => setPathAction(null)}
          onSubmit={(operation) => { setPathAction(null); submit(operation); }}
        />
      )}
      {canManage && trashOpen && (
        <ProjectDirectoryTrash source={source}
          onClose={() => setTrashOpen(false)}
          onRestore={(operation) => { setTrashOpen(false); submit(operation); }}
        />
      )}
      {handoff && <ProjectHandoffModal selection={handoff} onClose={() => setHandoff(null)} />}
    </>
  );
  return {
    toolbar: <>
      {toolbar}
      {unfinished && !handoff && (
        <View className="items-start border-b border-border px-4 py-2">
          <Button variant="outline" onPress={() => setHandoff(unfinished.selection)}>
            <Text>{t("handoff.resume")}</Text>
          </Button>
        </View>
      )}
    </>,
    rowActions,
    dialogs,
  };
}
