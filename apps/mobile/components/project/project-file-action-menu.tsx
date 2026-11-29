import { useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Text } from "@/components/ui/text";
import { IconButton } from "@/components/ui/icon-button";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { canSelectHandoff, selectionEndpoint, type HandoffSelection } from "@/data/project-handoff";
import { projectHandoffKey, useProjectHandoffAttempts } from "@/data/project-handoff-attempt";
import { runtimeListOptions } from "@/data/queries/runtimes";
import { directoryRowIdentityOptions } from "@/data/queries/project-directory";
import { useT } from "@/lib/i18n";

type Props = {
  readonly file: Omit<HandoffSelection, "intent" | "fileId"> & {
    readonly fileId?: string;
    readonly size?: number;
    readonly directoryId?: string;
    readonly metadataOnly?: true;
  };
  readonly canManage: boolean;
  readonly onHandoff: (selection: HandoffSelection) => void;
  readonly children?: (fileId: string) => ReactNode;
};

export function ProjectFileActionMenu({ file, canManage, onHandoff, children }: Props) {
  const { t } = useT("projects");
  const [open, setOpen] = useState(false);
  const needsIdentity = file.metadataOnly === true && !file.fileId;
  const identity = useQuery({ ...directoryRowIdentityOptions(file.source, file), enabled: open && needsIdentity });
  const resolvedId = needsIdentity && open && identity.isSuccess && !identity.isFetching && !identity.isPaused ? identity.data?.file_id : undefined;
  const fileId = file.fileId ?? resolvedId;
  const copy = fileId ? { source: file.source, path: file.path, directory: file.directory, fileId, intent: "copy" } as const : undefined;
  const move = copy ? { ...copy, intent: "move" } as const : undefined;
  const hasCopyAttempt = useProjectHandoffAttempts((state) => !!copy && Boolean(state[projectHandoffKey(copy)]));
  const hasMoveAttempt = useProjectHandoffAttempts((state) => !!move && Boolean(state[projectHandoffKey(move)]));
  const hasEndpoint = !!copy && !!selectionEndpoint(copy);
  const runtimes = useQuery({
    ...runtimeListOptions(file.source.workspaceId),
    enabled: open && (hasEndpoint || needsIdentity),
  });
  const devices = runtimes.isError ? [] : runtimes.data ?? [];
  const canCopy = hasCopyAttempt || (hasEndpoint && !!copy && canSelectHandoff(copy, devices));
  const canMove = hasMoveAttempt || (hasEndpoint && !!move && canManage && canSelectHandoff(move, devices));
  if (!needsIdentity && !hasEndpoint && !canManage) return null;

  return (
    <DropdownMenu onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <IconButton name="ellipsis-horizontal" accessibilityLabel={t("file_operations.item_actions")} />
      </DropdownMenuTrigger>
      <DropdownMenuContent>
        {fileId && children?.(fileId)}
        {canCopy && copy && (
          <DropdownMenuItem onPress={() => onHandoff(copy)}><Text>{t("handoff.copy")}</Text></DropdownMenuItem>
        )}
        {canMove && move && (
          <DropdownMenuItem onPress={() => onHandoff(move)}><Text>{t("handoff.move")}</Text></DropdownMenuItem>
        )}
        {(!fileId || (!canManage && !canCopy && !canMove)) && (
          <DropdownMenuLabel>{t(identity.isFetching || runtimes.isFetching ? "common:states.loading" : "handoff.unavailable")}</DropdownMenuLabel>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
