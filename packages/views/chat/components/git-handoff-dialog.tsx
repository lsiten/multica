"use client";

import { useId, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useAuthStore } from "@multica/core/auth";
import { useGitHandoffAttemptStore } from "@multica/core/chat";
import { useWorkspaceSlug } from "@multica/core/paths";
import { isProjectArchived, projectListOptions, projectResourcesOptions } from "@multica/core/projects";
import { runtimeDisplayName } from "@multica/core/runtimes";
import { runtimeListOptions } from "@multica/core/runtimes/queries";
import type { AgentRuntime, ProjectResource } from "@multica/core/types";
import { gitHandoffOidSchema, workspaceGitHandoffCapability, workspaceGitHandoffRequestSchema } from "@multica/core/types/workspace-git-handoff";
import { Button } from "@multica/ui/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@multica/ui/components/ui/dialog";
import { Label } from "@multica/ui/components/ui/label";
import { useT } from "../../i18n";
import { readGitHistory } from "../../platform/local-review-pages";
import { useGitHandoff } from "./use-git-handoff";
import { WorkspaceHandoffProgress } from "./workspace-handoff-progress";

export type GitHandoffDirectory = {
  readonly projectId: string;
  readonly resourceId: string;
  readonly runtimeId: string;
  readonly path: string;
};

type RegisteredRepository = { readonly id: string; readonly origin: string; readonly label: string };

function repositoryOrigin(value: string): string | undefined {
  if (!value || /[\s?#]/.test(value) || value.includes("\0")) return;
  const scp = value.includes("://") ? undefined : /^(?:[^@:/]+@)?([^@:/]+):([^:]+)$/.exec(value);
  try {
    const url = new URL(scp ? `ssh://${scp[1]}/${scp[2]}` : value);
    if (url.password || !url.hostname || !["https:", "http:", "ssh:", "git:"].includes(url.protocol)) return;
    const port = (url.protocol === "ssh:" && url.port === "22") || (url.protocol === "git:" && url.port === "9418") ? "" : url.port;
    const path = decodeURIComponent(url.pathname).replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
    if (path) return `${url.hostname.toLowerCase()}${port ? `:${port}` : ""}/${path}`;
  } catch (error) {
    if (!(error instanceof TypeError || error instanceof URIError)) throw error;
  }
  return undefined;
}

function registeredRepositories(resources: readonly ProjectResource[] | undefined, projectId: string): RegisteredRepository[] {
  return (resources ?? []).flatMap((resource) => {
    const ref = resource.resource_ref;
    if (resource.project_id !== projectId || resource.resource_type !== "github_repo" || !("url" in ref) || typeof ref.url !== "string") return [];
    const origin = repositoryOrigin(ref.url);
    return origin ? [{ id: resource.id, origin, label: resource.label || origin }] : [];
  });
}

function supportsGitHandoff(runtime: AgentRuntime) {
  const capabilities = runtime.metadata.capabilities;
  return runtime.status === "online" && !!runtime.daemon_id
    && Array.isArray(capabilities) && capabilities.includes(workspaceGitHandoffCapability);
}

export function GitHandoffLauncher({ wsId, source, head }: {
  readonly wsId: string;
  readonly source: GitHandoffDirectory;
  readonly head: string;
}) {
  const { t } = useT("chat");
  const slug = useWorkspaceSlug();
  const userId = useAuthStore((state) => state.user?.id);
  const scope = (commit: string) => JSON.stringify([userId, wsId, source.projectId, source.resourceId, source.runtimeId, source.path, commit]);
  const hasAttempt = useGitHandoffAttemptStore((state) => Boolean(state[scope(head)]));
  const sourceResources = useQuery(projectResourcesOptions(wsId, source.projectId));
  const runtimes = useQuery(runtimeListOptions(wsId, undefined, slug ?? undefined));
  const [selection, setSelection] = useState<{ head: string; scope: string }>();
  const selected = selection && selection.scope === scope(selection.head) ? selection : undefined;
  const registered = sourceResources.isError ? undefined : sourceResources.data?.find((resource) =>
    resource.workspace_id === wsId && resource.project_id === source.projectId && resource.id === source.resourceId);
  const availableRuntimes = runtimes.isError ? [] : runtimes.data ?? [];
  const sourceRuntime = availableRuntimes.find((runtime) => runtime.id === source.runtimeId);
  const ref = registered?.resource_ref;
  const repositories = registeredRepositories(sourceResources.data, source.projectId);
  const validSource = registered?.resource_type === "local_directory" && ref && "local_path" in ref && ref.local_path === source.path
    && "daemon_id" in ref && sourceRuntime?.daemon_id && sourceRuntime.daemon_id === ref.daemon_id
    && sourceRuntime.runtime_mode === "local" && sourceRuntime.status === "online"
    && sourceRuntime.workspace_id === wsId && !!userId && sourceRuntime.owner_id === userId;
  const sender = validSource && repositories.length > 0
    ? supportsGitHandoff(sourceRuntime) ? sourceRuntime : availableRuntimes.find((runtime) =>
      runtime.daemon_id === sourceRuntime.daemon_id && runtime.workspace_id === wsId && runtime.owner_id === userId
      && runtime.runtime_mode === "local" && supportsGitHandoff(runtime))
    : undefined;
  const sendingDirectory = sender ? { ...source, runtimeId: sender.id } : undefined;
  return <>
    {(sender || hasAttempt) && gitHandoffOidSchema.safeParse(head).success && (
      <Button size="sm" variant="outline" onClick={() => setSelection({ head, scope: scope(head) })}>{t(($) => $.git_handoff.send)}</Button>
    )}
    {selected && <GitHandoffDialog key={selected.scope} attemptScope={selected.scope} wsId={wsId} source={sendingDirectory}
      repositories={repositories} runtimes={availableRuntimes} head={selected.head} close={() => setSelection(undefined)} />}
  </>;
}

const selectClass = "h-8 w-full min-w-0 rounded-md border bg-background px-2 text-body text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

function GitHandoffDialog({ wsId, source, repositories, runtimes, head, attemptScope, close }: {
  readonly wsId: string;
  readonly source: GitHandoffDirectory | undefined;
  readonly repositories: readonly RegisteredRepository[];
  readonly runtimes: readonly AgentRuntime[];
  readonly head: string;
  readonly attemptScope: string;
  readonly close: () => void;
}) {
  const { t } = useT("chat");
  const userId = useAuthStore((state) => state.user?.id);
  const id = useId();
  const [repositoryId, setRepositoryId] = useState("");
  const [projectId, setProjectId] = useState("");
  const [targetId, setTargetId] = useState("");
  const [composing, setComposing] = useState(false);
  const handoff = useGitHandoff(wsId, true, attemptScope);
  const editable = !handoff.busy &&
    (!handoff.attempt || composing || handoff.state === "failed" || handoff.state === "canceled");
  const projects = useQuery(projectListOptions(wsId));
  const resources = useQuery({ ...projectResourcesOptions(wsId, projectId), enabled: !!projectId, retry: false });
  const repository = repositories.find((item) => item.id === repositoryId);
  const compatibleRepositories = repository ? registeredRepositories(resources.data, projectId).filter((item) => item.origin === repository.origin) : [];
  const targetRepo = compatibleRepositories.length === 1 ? compatibleRepositories[0] : undefined;
  const directories = source && targetRepo && !resources.isError ? (resources.data ?? []).flatMap((resource) => {
    const ref = resource.resource_ref;
    if (resource.workspace_id !== wsId || resource.project_id !== projectId || resource.resource_type !== "local_directory"
      || !("daemon_id" in ref) || !("local_path" in ref)
      || typeof ref.local_path !== "string" || !ref.local_path) return [];
    const path = ref.local_path;
    return runtimes.filter((runtime) => runtime.id !== source.runtimeId && runtime.daemon_id === ref.daemon_id
      && runtime.workspace_id === wsId && runtime.runtime_mode === "local"
      && !!userId && runtime.owner_id === userId && supportsGitHandoff(runtime)).map((runtime) => ({
      id: `${source.runtimeId}:${resource.id}:${runtime.id}`, resourceId: resource.id, runtimeId: runtime.id,
      label: `${path} · ${runtimeDisplayName(runtime)}`, path,
    }));
  }) : [];
  const target = directories.find((directory) => directory.id === targetId);
  const targetHistory = useQuery({
    queryKey: ["git-handoff-target-head", wsId, projectId, target?.resourceId, target?.runtimeId, target?.path],
    queryFn: ({ signal }) => {
      if (!target) throw new Error("Missing Git handoff destination");
      return readGitHistory({ workspace_id: wsId, runtime_id: target.runtimeId, project_resource_id: target.resourceId, path: target.path, limit: 1 }, signal);
    },
    enabled: !!target && editable,
    staleTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
    networkMode: "always",
  });
  const base = targetHistory.data?.head;
  const validBase = !!base && base !== head && base.length === head.length && gitHandoffOidSchema.safeParse(base).success;
  const loadError = !source || projects.isError || resources.isError || targetHistory.isError;
  const pending = projects.isPending || (!!projectId && resources.isPending) || (!!target && targetHistory.isFetching);
  const mayClose = !handoff.busy && handoff.state !== "starting" && handoff.state !== "receiving";
  const projectOptions = projects.data?.filter((project) => !isProjectArchived(project)) ?? [];
  const canSubmit = editable && !loadError && !pending && !!target && !!targetRepo && !!repository && validBase
    && projectOptions.some((project) => project.id === projectId);

  return <Dialog open onOpenChange={(isOpen) => { if (!isOpen && mayClose) close(); }}>
    <DialogContent showCloseButton={false}>
      <DialogHeader>
        <DialogTitle>{t(($) => $.git_handoff.send)}</DialogTitle>
        <DialogDescription>{t(($) => $.git_handoff.description)}</DialogDescription>
      </DialogHeader>
      <form className="min-w-0 space-y-4" onSubmit={(event) => {
        event.preventDefault();
        if (!canSubmit || !source || !repository || !target || !targetRepo || !base) return;
        const request = workspaceGitHandoffRequestSchema.safeParse({
          id: crypto.randomUUID(),
          source: { runtime_id: source.runtimeId, project_resource_id: source.resourceId, path: source.path, repository_resource_id: repository.id },
          destination: { runtime_id: target.runtimeId, project_resource_id: target.resourceId, path: target.path, repository_resource_id: targetRepo.id },
          base_oid: base, head_oid: head,
        });
        if (request.success) {
          setComposing(false);
          handoff.submit(request.data);
        }
      }}>
        <div className="space-y-1">
          <p className="text-caption text-muted-foreground">{t(($) => $.git_handoff.commit)}</p>
          <code className="block break-all text-caption" dir="ltr">{head}</code>
        </div>
        <div className="space-y-2">
          <Label htmlFor={`${id}-repo`}>{t(($) => $.git_handoff.repository)}</Label>
          <select id={`${id}-repo`} className={selectClass} value={repositoryId} disabled={!editable} onChange={(event) => { setRepositoryId(event.target.value); setTargetId(""); }}>
            <option value="">{t(($) => $.git_handoff.select_repository)}</option>
            {repositories.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
          </select>
        </div>
        <div className="space-y-2">
          <Label htmlFor={`${id}-project`}>{t(($) => $.workspace_handoff.project)}</Label>
          <select id={`${id}-project`} className={selectClass} value={projectId} disabled={!editable || !projectOptions.length} onChange={(event) => { setProjectId(event.target.value); setTargetId(""); }}>
            <option value="">{t(($) => $.workspace_handoff.select_project)}</option>
            {projectOptions.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}
          </select>
        </div>
        <div className="space-y-2">
          <Label htmlFor={`${id}-target`}>{t(($) => $.workspace_handoff.runtime_directory)}</Label>
          <select id={`${id}-target`} className={selectClass} value={targetId} disabled={!editable || !directories.length} onChange={(event) => setTargetId(event.target.value)}>
            <option value="">{t(($) => $.workspace_handoff.select_directory)}</option>
            {directories.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
          </select>
        </div>
        {validBase && <div className="space-y-1">
          <p className="text-caption text-muted-foreground">{t(($) => $.git_handoff.target_head)}</p>
          <code className="block break-all text-caption" dir="ltr">{base}</code>
        </div>}
        {editable && loadError && <p role="alert" className="text-body text-destructive">{t(($) => $.git_handoff.load_failed)}</p>}
        {editable && !loadError && pending && <p role="status" className="text-body text-muted-foreground">{t(($) => $.doc_file_list.loading)}</p>}
        {editable && !loadError && !pending && target && !validBase && <p role="status" className="text-body">{t(($) => $.git_handoff.base_unavailable)}</p>}
        {editable && !loadError && !pending && !!repository && !!projectId && !directories.length && (
          <p role="status" className="text-body">{t(($) => $.git_handoff.unavailable)}</p>
        )}
        {handoff.attempt && !composing && <p role="status" className="text-body">{t(($) => $.git_handoff[handoff.busy ? "working" : handoff.state])}</p>}
        {handoff.state === "receiving" && handoff.receipt?.progress && (
          <WorkspaceHandoffProgress progress={handoff.receipt.progress} label={t(($) => $.git_handoff.receiving)} />
        )}
        {handoff.state === "copied" && !composing && <code className="block select-text break-all text-caption" dir="ltr">{handoff.receipt?.isolated_ref}</code>}
        <DialogFooter className="flex-wrap">
          {mayClose && <Button type="button" variant="outline" onClick={close}>{t(($) => $.file_creation.close)}</Button>}
          {handoff.canCancel && <Button type="button" variant="outline" onClick={handoff.cancel}>{t(($) => $.git_handoff.cancel)}</Button>}
          {handoff.canCheck && <Button type="button" variant="outline" disabled={handoff.checking} onClick={handoff.check}>{t(($) => $.workspace_handoff.check_status)}</Button>}
          {handoff.canRetry && <Button type="button" disabled={handoff.busy || handoff.checking} onClick={handoff.retry}>{t(($) => $.workspace_handoff.retry)}</Button>}
          {handoff.state === "copied" && !composing && source && <Button type="button" onClick={() => {
            setTargetId("");
            setComposing(true);
          }}>{t(($) => $.git_handoff.send_another)}</Button>}
          {editable && <Button type="submit" disabled={!canSubmit}>{t(($) => $.git_handoff.send)}</Button>}
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}
