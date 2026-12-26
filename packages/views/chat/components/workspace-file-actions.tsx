"use client";

import { useQuery } from "@tanstack/react-query";
import { useLayoutEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { findPendingWorkspaceFileOperation, useWorkspaceFileOperationStore, type WorkspaceFileOperationContext } from "@multica/core/chat";
import { workspaceFileOperationCapabilitiesOptions } from "@multica/core/chat/queries";
import { Copy, Ellipsis, FolderInput, Loader2, Trash2 } from "@multica/ui/icons";
import { IconButton } from "@multica/ui/components/common/icon-button";
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem } from "@multica/ui/components/ui/dropdown-menu";
import { copyText } from "@multica/ui/lib/clipboard";
import { useT } from "../../i18n";
import type { WorkspaceFileChoice } from "./workspace-file-operation-dialog";

export function WorkspaceFileActions({ context, path, fileId, directory, supported, resolveFileId, onIdentityUnavailable, onChoose, onCopy, onMove }: {
  readonly context: WorkspaceFileOperationContext | null;
  readonly path: string;
  readonly fileId?: string;
  readonly directory: boolean;
  readonly supported: boolean;
  readonly resolveFileId?: (signal: AbortSignal) => Promise<string | null>;
  readonly onIdentityUnavailable: () => void;
  readonly onCopy?: (fileId: string) => void;
  readonly onMove?: (fileId: string) => void;
  readonly onChoose: (choice: WorkspaceFileChoice) => void;
}) {
  const { t } = useT("chat");
  const { t: tProjects } = useT("projects");
  const { data } = useQuery({ ...workspaceFileOperationCapabilitiesOptions(), enabled: !!context && supported });
  const pending = useWorkspaceFileOperationStore((state) => !!context && !!findPendingWorkspaceFileOperation(state.pending, context));
  const active = useRef<AbortController | null>(null);
  const [resolving, setResolving] = useState(false);
  useLayoutEffect(() => () => {
    active.current?.abort();
    active.current = null;
  }, []);

  async function withIdentity(choose: (id: string) => void) {
    if (fileId) {
      choose(fileId);
      return;
    }
    if (active.current || !resolveFileId) return;
    const attempt = new AbortController();
    active.current = attempt;
    setResolving(true);
    let resolved: string | null;
    try {
      resolved = await resolveFileId(attempt.signal);
    } catch (error) {
      if (attempt.signal.aborted) return;
      if (error instanceof Error && error.name === "AbortError") return;
      identityUnavailable();
      return;
    } finally {
      if (active.current === attempt) {
        active.current = null;
        setResolving(false);
      }
    }
    if (attempt.signal.aborted) return;
    if (resolved) choose(resolved);
    else identityUnavailable();
  }

  function identityUnavailable() {
    toast.error(t(($) => $.file_operations.failed));
    onIdentityUnavailable();
  }

  const canManage = context && supported && data?.workspace_file_selection_supported === true && data.workspace_file_operations_supported === true;
  return <DropdownMenu><DropdownMenuTrigger disabled={resolving} render={<IconButton size="icon-xs" className="shrink-0" aria-busy={resolving} label={`${t(($) => $.file_operations.actions)} ${path}`} />}>{resolving ? <Loader2 className="animate-spin motion-reduce:animate-none" /> : <Ellipsis />}</DropdownMenuTrigger>
    <DropdownMenuContent align="end">
      <DropdownMenuItem onClick={() => void copyText(path).then((copied) => {
        if (copied) toast.success(t(($) => $.message_list.copied_toast));
        else toast.error(t(($) => $.message_list.copy_failed_toast));
      })}><Copy />{tProjects(($) => $.resources.copy_path)}</DropdownMenuItem>
      {onCopy && <DropdownMenuItem onClick={() => void withIdentity(onCopy)}><Copy />{t(($) => $.workspace_handoff.title)}</DropdownMenuItem>}
      {onMove && <DropdownMenuItem disabled={pending} onClick={() => void withIdentity(onMove)}><FolderInput />{t(($) => $.workspace_handoff.move_title)}</DropdownMenuItem>}
      {canManage && <><DropdownMenuItem disabled={pending} onClick={() => void withIdentity((id) => onChoose({ context, directory, operation: { kind: "move", path, destination: path, expected_file_id: id } }))}><FolderInput />{t(($) => $.file_operations.move)}</DropdownMenuItem>
      <DropdownMenuItem disabled={pending} variant="destructive" onClick={() => void withIdentity((id) => onChoose({ context, directory, operation: { kind: "trash", path, expected_file_id: id } }))}><Trash2 />{t(($) => $.file_operations.trash)}</DropdownMenuItem></>}
    </DropdownMenuContent>
  </DropdownMenu>;
}
