import { queryOptions } from "@tanstack/react-query";
import type { ProjectResource, RuntimeDevice } from "@multica/core/types";
import { randomUUID } from "expo-crypto";
import {
  gitHandoffOidSchema,
  workspaceGitHandoffCapability,
  workspaceGitHandoffRequestSchema,
} from "@multica/core/types/workspace-git-handoff";
import { z } from "zod";
import { api } from "@/data/api";
import {
  findProjectDirectoryRuntime,
  projectDirectoryReference,
  type ProjectDirectorySource,
} from "@/data/project-directory";
import { handoffSourceHost, isHandoffSourceRuntime } from "@/data/project-handoff";
import { cachedDirectoryRuntime, projectDirectoryKey } from "@/data/queries/project-directory";
import { readPeerGitHistory } from "@/data/workspace-review-metadata";
import { assertWorkspaceReadActive } from "@/data/workspace-review-channel";

type Repository = { readonly id: string; readonly origin: string; readonly label: string };
export type GitCheckout = {
  readonly directory: ProjectDirectorySource;
  readonly repository: Repository;
};
const repoRefSchema = z.object({ url: z.string() });

function repositoryOrigin(value: string) {
  if (!value || /[\s?#]/.test(value) || value.includes("\0")) return undefined;
  const scp = value.includes("://") ? undefined : /^(?:[^@:/]+@)?([^@:/]+):([^:]+)$/.exec(value);
  try {
    const url = new URL(scp ? `ssh://${scp[1]}/${scp[2]}` : value);
    if (url.password || !url.hostname || !["https:", "http:", "ssh:", "git:"].includes(url.protocol))
      return undefined;
    const port =
      (url.protocol === "ssh:" && url.port === "22") || (url.protocol === "git:" && url.port === "9418")
        ? ""
        : url.port;
    const path = decodeURIComponent(url.pathname)
      .replace(/^\/+|\/+$/g, "")
      .replace(/\.git$/i, "");
    return path ? `${url.hostname.toLowerCase()}${port ? `:${port}` : ""}/${path}` : undefined;
  } catch (error) {
    if (error instanceof TypeError || error instanceof URIError) return undefined;
    throw error;
  }
}

function repositories(
  resources: readonly ProjectResource[],
  scope: { readonly workspaceId: string; readonly projectId: string },
) {
  return resources.flatMap((resource): Repository[] => {
    if (
      resource.workspace_id !== scope.workspaceId ||
      resource.project_id !== scope.projectId ||
      resource.resource_type !== "github_repo"
    )
      return [];
    const ref = repoRefSchema.safeParse(resource.resource_ref).data;
    const origin = ref && repositoryOrigin(ref.url);
    return origin ? [{ id: resource.id, origin, label: resource.label || origin }] : [];
  });
}

function gitCapable(runtime: RuntimeDevice) {
  const capabilities = runtime.metadata.capabilities;
  return Array.isArray(capabilities) && capabilities.includes(workspaceGitHandoffCapability);
}

export function gitSourceCheckouts(
  source: ProjectDirectorySource,
  resources: readonly ProjectResource[],
  runtimes: readonly RuntimeDevice[],
): GitCheckout[] {
  const resource = resources.find(
    (item) =>
      item.id === source.resourceId &&
      item.project_id === source.projectId &&
      item.workspace_id === source.workspaceId,
  );
  const ref = resource && projectDirectoryReference(resource);
  const host = handoffSourceHost(source, runtimes);
  if (!ref || ref.local_path !== source.rootPath || host?.daemonId !== ref.daemon_id) return [];
  const eligible = host.runtimes.filter(gitCapable);
  const sender =
    eligible.find(({ id }) => id === source.runtimeId) ??
    findProjectDirectoryRuntime(
      {
        workspaceId: source.workspaceId,
        userId: source.userId,
        daemonId: host.daemonId,
      },
      eligible,
    );
  if (!sender) return [];
  const directory = { ...source, runtimeId: sender.id };
  return repositories(resources, source).map((repository) => ({ directory, repository }));
}

export function gitDestinationCheckouts(
  source: GitCheckout,
  target: { readonly projectId: string; readonly resources: readonly ProjectResource[] },
  runtimes: readonly RuntimeDevice[],
) {
  const { directory } = source;
  const originRuntime = runtimes.find(({ id }) => id === directory.runtimeId);
  if (!isHandoffSourceRuntime(originRuntime, directory) || !gitCapable(originRuntime)) return [];
  const matches = repositories(target.resources, {
    workspaceId: directory.workspaceId,
    projectId: target.projectId,
  }).filter((repo) => repo.origin === source.repository.origin);
  const [repository] = matches;
  if (!repository || matches.length !== 1) return [];
  const eligible = runtimes.filter((runtime) => runtime.status === "online" && gitCapable(runtime));
  return target.resources.flatMap((resource) => {
    if (resource.workspace_id !== directory.workspaceId || resource.project_id !== target.projectId)
      return [];
    const ref = projectDirectoryReference(resource);
    if (!ref || ref.daemon_id === originRuntime.daemon_id) return [];
    const peer = findProjectDirectoryRuntime(
      {
        workspaceId: directory.workspaceId,
        userId: directory.userId,
        daemonId: ref.daemon_id,
      },
      eligible,
    );
    if (!peer) return [];
    return [
      {
        directory: {
          ...directory,
          taskId: undefined,
          projectId: target.projectId,
          resourceId: resource.id,
          runtimeId: peer.id,
          rootPath: ref.local_path,
        },
        repository,
        label: resource.label || ref.label || ref.local_path,
        runtimeLabel: peer.custom_name?.trim() || peer.name,
      },
    ];
  });
}

export function gitTargetHeadOptions(target: GitCheckout | undefined) {
  return queryOptions({
    queryKey: [
      "git-target-head",
      target ? projectDirectoryKey(target.directory) : null,
      target?.repository.id,
    ] as const,
    queryFn: async ({ signal, client }) => {
      if (!target) return null;
      const peer = await readPeerGitHistory(
        target.directory,
        {
          limit: 1,
          runtime: cachedDirectoryRuntime(client, target.directory),
        },
        signal,
      );
      assertWorkspaceReadActive(signal);
      const page =
        peer ??
        (await api.executeProjectDirectory(target.directory, { action: "git_history", limit: 1 }, signal));
      return page && "head" in page ? (gitHandoffOidSchema.safeParse(page.head).data ?? null) : null;
    },
    enabled: !!target,
    retry: false,
    gcTime: 0,
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
}

export function createGitHandoffRequest(
  source: GitCheckout,
  destination: GitCheckout,
  oids: { readonly base: string; readonly head: string },
) {
  if (
    source.repository.origin !== destination.repository.origin ||
    source.directory.workspaceId !== destination.directory.workspaceId ||
    source.directory.userId !== destination.directory.userId
  )
    return undefined;
  const endpoint = ({ directory, repository }: GitCheckout) => ({
    runtime_id: directory.runtimeId,
    project_resource_id: directory.resourceId,
    path: directory.rootPath,
    repository_resource_id: repository.id,
  });
  return workspaceGitHandoffRequestSchema.safeParse({
    id: randomUUID(),
    source: endpoint(source),
    destination: endpoint(destination),
    base_oid: oids.base,
    head_oid: oids.head,
  }).data;
}
