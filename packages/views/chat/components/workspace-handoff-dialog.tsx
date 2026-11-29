"use client";

import { useId, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useAuthStore } from "@multica/core/auth";
import { workspaceHandoffAttemptScope } from "@multica/core/chat";
import { useWorkspaceSlug } from "@multica/core/paths";
import { isProjectArchived, projectListOptions, projectResourcesOptions } from "@multica/core/projects";
import { runtimeDisplayName } from "@multica/core/runtimes";
import { runtimeListOptions } from "@multica/core/runtimes/queries";
import type { AgentRuntime } from "@multica/core/types";
import { workspaceOperationPathSchema } from "@multica/core/types/workspace-file-operation";
import type { WorkspaceHandoffSource } from "@multica/core/types/workspace-handoff";
import { Button } from "@multica/ui/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@multica/ui/components/ui/dialog";
import { Input } from "@multica/ui/components/ui/input";
import { Label } from "@multica/ui/components/ui/label";
import { useT } from "../../i18n";
import { useWorkspaceHandoff } from "./use-workspace-handoff";
import { WorkspaceHandoffProgress } from "./workspace-handoff-progress";

export type WorkspaceHandoffChoice = {
  readonly source: WorkspaceHandoffSource;
  readonly intent: "copy" | "move";
  readonly path: string;
  readonly directory: boolean;
};

function hasCapability(runtime: AgentRuntime, capability: string) {
  const capabilities = runtime.metadata.capabilities;
  return Array.isArray(capabilities) && capabilities.includes(capability);
}

function canReceive(source: AgentRuntime, destination: AgentRuntime, userId: string | undefined, directory: boolean) {
  if (source.status !== "online" || destination.status !== "online" || !userId || destination.owner_id !== userId) return false;
  if (source.daemon_id === destination.daemon_id) {
    return source.owner_id === userId && hasCapability(source, "workspace-local-handoff-v1")
      && hasCapability(destination, "workspace-local-handoff-v1");
  }
  if (directory) {
    return hasCapability(source, "workspace-folder-handoff-v1")
      && hasCapability(destination, "workspace-folder-handoff-v1");
  }
  return hasCapability(source, "workspace-transfer-download-v1")
    && hasCapability(destination, "workspace-transfer-receive-v1");
}

const selectClass = "h-8 w-full min-w-0 rounded-md border bg-background px-2 text-body text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

export function WorkspaceHandoffDialog({ wsId, choice, open, onOpenChange }: {
  readonly wsId: string;
  readonly choice: WorkspaceHandoffChoice;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const { t } = useT("chat");
  const accountId = useAuthStore((state) => state.user?.id);
  const scope = workspaceHandoffAttemptScope(wsId, accountId, choice.source, choice.intent);
  const handoff = useWorkspaceHandoff(wsId, open, { intent: choice.intent, scope, sourcePath: choice.path, accountId });
  const move = choice.intent === "move";
  const [projectId, setProjectId] = useState("");
  const [targetId, setTargetId] = useState("");
  const [path, setPath] = useState(() => choice.path.split("/").at(-1) ?? "");
  const changeOpen = (next: boolean) => {
    if (!next) handoff.pauseMove();
    onOpenChange(next);
  };
  return <Dialog open={open} onOpenChange={changeOpen}>
    <DialogContent>
      <DialogHeader>
        <DialogTitle>{t(($) => move ? $.workspace_handoff.move_title : $.workspace_handoff.title)}</DialogTitle>
        <DialogDescription className="break-all" dir="ltr">{choice.path}</DialogDescription>
        {move && <p className="text-caption text-muted-foreground">{t(($) => $.workspace_handoff.move_hint)}</p>}
      </DialogHeader>
      <WorkspaceHandoffForm {...{ wsId, choice, handoff, projectId, setProjectId, targetId, setTargetId, path, setPath }} close={() => changeOpen(false)} />
    </DialogContent>
  </Dialog>;
}

function WorkspaceHandoffForm({ wsId, choice, handoff, projectId, setProjectId, targetId, setTargetId, path, setPath, close }: {
  readonly wsId: string;
  readonly choice: WorkspaceHandoffChoice;
  readonly handoff: ReturnType<typeof useWorkspaceHandoff>;
  readonly projectId: string;
  readonly setProjectId: (id: string) => void;
  readonly targetId: string;
  readonly setTargetId: (id: string) => void;
  readonly path: string;
  readonly setPath: (path: string) => void;
  readonly close: () => void;
}) {
  const { t } = useT("chat");
  const slug = useWorkspaceSlug();
  const userId = useAuthStore((state) => state.user?.id);
  const id = useId();
  const move = choice.intent === "move";
  const projects = useQuery(projectListOptions(wsId));
  const runtimes = useQuery({ ...runtimeListOptions(wsId, undefined, slug ?? undefined), enabled: !!projectId });
  const resources = useQuery({ ...projectResourcesOptions(wsId, projectId), enabled: !!projectId, retry: false });
  const available = (runtimes.data ?? []).filter((runtime) =>
    runtime.workspace_id === wsId && runtime.status === "online" && !!runtime.daemon_id,
  );
  const origin = available.find((runtime) => runtime.id === choice.source.runtime_id);
  const registered = choice.source.project_resource_id !== undefined;
  const ownedLocal = (runtime: AgentRuntime) => !!userId && runtime.owner_id === userId && runtime.runtime_mode === "local";
  // Registered folders share file identities on one daemon. Task bindings retain their exact runtime.
  const senders = origin && (!registered || ownedLocal(origin)) ? [
    origin,
    ...(registered ? available.filter((runtime) =>
      runtime.id !== origin.id && runtime.daemon_id === origin.daemon_id && ownedLocal(runtime),
    ) : []),
  ] : [];
  const moveCapability = choice.directory ? "workspace-verified-folder-move-v1" : "workspace-verified-move-v1";
  const eligibleSenders = move ? senders.filter((runtime) =>
    runtime.owner_id === userId && hasCapability(runtime, moveCapability),
  ) : senders;
  const targets = (resources.data ?? []).flatMap((resource) => {
    const ref = resource.resource_ref;
    if (resource.workspace_id !== wsId || resource.project_id !== projectId || resource.resource_type !== "local_directory"
      || !origin || !("local_path" in ref) || !("daemon_id" in ref)) return [];
    const { local_path: localPath, daemon_id: daemonId } = ref;
    if (typeof localPath !== "string" || typeof daemonId !== "string") return [];
    if (move && (resource.id === choice.source.project_resource_id || (
      origin.daemon_id === daemonId && choice.source.path?.replace(/[\\/]+$/, "") === localPath.replace(/[\\/]+$/, "")
    ))) return [];
    return available.flatMap((runtime) => {
      if (runtime.daemon_id !== daemonId || !ownedLocal(runtime) || (move && !hasCapability(runtime, moveCapability))) return [];
      const sender = eligibleSenders.find((candidate) => canReceive(candidate, runtime, userId, choice.directory));
      if (!sender) return [];
      return [{
        id: `${sender.id}:${resource.id}:${runtime.id}`,
        resourceId: resource.id,
        sourceRuntimeId: sender.id,
        runtimeId: runtime.id,
        root: localPath,
        cancellable: sender.daemon_id !== runtime.daemon_id,
        label: `${localPath} · ${runtimeDisplayName(runtime)}`,
      }];
    });
  });
  const projectOptions = projects.data?.filter((project) => !isProjectArchived(project)) ?? [];
  const target = targets.find((item) => item.id === targetId);
  const pathValid = workspaceOperationPathSchema.safeParse(path).success;
  const settled = (!move && handoff.state === "copied") || handoff.state === "canceled" || handoff.state === "failed" || handoff.state === "moved";
  const editable = (!handoff.request || settled) && !handoff.busy;
  const confirmed = handoff.state === "copied" || handoff.state === "moved" ? handoff.request?.destination : undefined;
  const sameDestination = !!confirmed && !!target && confirmed.runtime_id === target.runtimeId
    && confirmed.project_resource_id === target.resourceId && confirmed.relative_path === path;
  const pending = projects.isPending || (!!projectId && (runtimes.isPending || resources.isPending));
  const loadError = projects.isError || (!!projectId && (runtimes.isError || resources.isError));
  const canSubmit = editable && !!target && pathValid && !loadError && !sameDestination;
  const busy = handoff.busy || handoff.checkingStatus;
  const progress = handoff.progress;
  const status = handoff.request && t(($) => {
    const messages = $.workspace_handoff;
    if (handoff.finishing) return messages.finishing_move;
    if (handoff.busy) return messages.working;
    if (handoff.cancelUnconfirmed) return move ? messages.move_unknown : messages.unknown;
    if (move && handoff.sourceUnknown) return messages.move_source_unknown;
    if (move && handoff.state === "unknown") return messages.move_unknown;
    if (move && handoff.retained) return messages.move_source_retained;
    if (move && handoff.directMove) return messages.moved_directly;
    if (move && handoff.state === "copied") return messages.move_ready;
    if (handoff.state === "failed" && handoff.errorCode === "workspace_handoff_destination_exists") return messages.destination_exists;
    return messages[handoff.state];
  });

  return <form className="min-w-0 space-y-4" onSubmit={(event) => {
    event.preventDefault();
    if (!canSubmit || !target) return;
    handoff.submit({
      id: crypto.randomUUID(),
      source: { ...choice.source, runtime_id: target.sourceRuntimeId },
      destination: { runtime_id: target.runtimeId, project_resource_id: target.resourceId, path: target.root, relative_path: path },
      ...(move && choice.directory ? { prepare_folder_move: true } : {}),
    }, target.cancellable, move && !choice.directory);
  }}>
    <div className="space-y-2">
      <Label htmlFor={`${id}-project`}>{t(($) => $.workspace_handoff.project)}</Label>
      <select id={`${id}-project`} className={selectClass} value={projectId} disabled={!editable || !projectOptions.length} onChange={(event) => { setProjectId(event.target.value); setTargetId(""); }}>
        <option value="">{t(($) => $.workspace_handoff.select_project)}</option>
        {projectOptions.map((project) => <option key={project.id} value={project.id}>{project.title}</option>)}
      </select>
    </div>
    <div className="space-y-2">
      <Label htmlFor={`${id}-target`}>{t(($) => $.workspace_handoff.runtime_directory)}</Label>
      <select id={`${id}-target`} className={selectClass} value={targetId} disabled={!editable || !targets.length} onChange={(event) => setTargetId(event.target.value)}>
        <option value="">{t(($) => $.workspace_handoff.select_directory)}</option>
        {targets.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
      </select>
    </div>
    <div className="space-y-2">
      <Label htmlFor={`${id}-path`}>{t(($) => $.workspace_handoff.relative_path)}</Label>
      <Input id={`${id}-path`} value={path} onChange={(event) => setPath(event.target.value)} disabled={!editable} dir="ltr" aria-invalid={!pathValid} />
      <p className="text-caption text-muted-foreground">{t(($) => !pathValid ? $.file_creation.invalid_path : $.workspace_handoff.path_hint)}</p>
    </div>
    {loadError && <p role="alert" className="text-body text-destructive">{t(($) => $.workspace_handoff.load_failed)}</p>}
    {!loadError && pending && <p role="status" className="text-body text-muted-foreground">{t(($) => $.doc_file_list.loading)}</p>}
    {!loadError && !pending && (!projectOptions.length || (projectId && !targets.length)) && (
      <p role="status" className="text-body text-muted-foreground">{t(($) => $.workspace_handoff.unavailable)}</p>
    )}
    {status && <p role="status" className="text-body">{status}</p>}
    {progress && (
      <WorkspaceHandoffProgress progress={progress} label={t(($) => $.workspace_handoff.receiving)} />
    )}
    <DialogFooter className="flex-wrap">
      <Button type="button" variant={sameDestination || handoff.state === "moved" ? "default" : "outline"} onClick={close}>{t(($) => $.file_creation.close)}</Button>
      {handoff.canCancel && <Button type="button" variant="outline" onClick={handoff.cancel} disabled={handoff.busy}>{t(($) => move ? $.workspace_handoff.cancel_move : $.workspace_handoff.cancel)}</Button>}
      {handoff.canCheckStatus && <Button type="button" variant="outline" onClick={handoff.checkStatus} disabled={busy}>{t(($) => $.workspace_handoff.check_status)}</Button>}
      {handoff.canRetryStart && <Button type="button" onClick={handoff.retryStart} disabled={busy}>{t(($) => $.workspace_handoff.retry)}</Button>}
      {handoff.canFinish && <Button type="button" onClick={handoff.finishMove} disabled={busy}>{t(($) => $.workspace_handoff.finish_move)}</Button>}
      {editable && !sameDestination && <Button type="submit" disabled={!canSubmit}>{t(($) => move ? $.workspace_handoff.move : $.workspace_handoff.copy)}</Button>}
    </DialogFooter>
  </form>;
}
