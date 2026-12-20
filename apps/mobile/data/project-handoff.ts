import { directoryTarget } from "@/data/project-directory";
import type { ProjectResource, RuntimeDevice } from "@multica/core/types";
import { workspaceHandoffSourceSchema } from "@multica/core/types/workspace-handoff";
import {
  findProjectDirectoryRuntime,
  projectDirectoryReference,
  type ProjectDirectorySource,
} from "@/data/project-directory";

export type HandoffIntent = "copy" | "move";

export type HandoffSelection = {
  readonly source: ProjectDirectorySource;
  readonly fileId: string;
  readonly path: string;
  readonly directory: boolean;
  readonly intent: HandoffIntent;
};

export type HandoffDestination = {
  readonly projectId: string;
  readonly resourceId: string;
  readonly runtimeId: string;
  readonly sourceRuntimeId: string;
  readonly rootPath: string;
  readonly label: string;
  readonly runtimeLabel: string;
  readonly cancellable: boolean;
};

function supports(runtime: RuntimeDevice, capability: string) {
  const capabilities = runtime.metadata.capabilities;
  return Array.isArray(capabilities) && capabilities.includes(capability);
}

function verifiedMoveCapability(directory: boolean) {
  return directory ? "workspace-verified-folder-move-v1" : "workspace-verified-move-v1";
}

export function isHandoffSourceRuntime(
  runtime: RuntimeDevice | undefined,
  source: ProjectDirectorySource,
): runtime is RuntimeDevice {
  return (
    !!runtime?.daemon_id &&
    runtime.id === source.runtimeId &&
    runtime.status === "online" &&
    runtime.runtime_mode === "local" &&
    runtime.workspace_id === source.workspaceId &&
    runtime.owner_id === source.userId
  );
}

export function handoffSourceHost(source: ProjectDirectorySource, runtimes: readonly RuntimeDevice[]) {
  const current = runtimes.find(({ id }) => id === source.runtimeId);
  if (!current?.daemon_id || !isHandoffSourceRuntime(current, source)) return undefined;
  return {
    daemonId: current.daemon_id,
    runtimes: runtimes.filter(
      (runtime) =>
        runtime.daemon_id === current.daemon_id &&
        runtime.workspace_id === source.workspaceId &&
        runtime.owner_id === source.userId &&
        runtime.runtime_mode === "local" &&
        runtime.status === "online",
    ),
  };
}

export function canSelectHandoff(
  selection: Pick<HandoffSelection, "source" | "directory" | "intent">,
  runtimes: readonly RuntimeDevice[],
) {
  return (
    handoffSourceHost(selection.source, runtimes)?.runtimes.some(
      (runtime) =>
        (selection.intent !== "move" || supports(runtime, verifiedMoveCapability(selection.directory))) &&
        (supports(runtime, "workspace-local-handoff-v1") ||
          supports(
            runtime,
            selection.directory ? "workspace-folder-handoff-v1" : "workspace-transfer-download-v1",
          )),
    ) === true
  );
}

export function selectionEndpoint(selection: HandoffSelection, runtimeId = selection.source.runtimeId) {
  return workspaceHandoffSourceSchema.safeParse({
    runtime_id: runtimeId,
    ...directoryTarget(selection.source),
    path: selection.source.rootPath,
    file_id: selection.fileId,
  }).data;
}

export function projectHandoffDestinations(
  selection: HandoffSelection,
  destination: { readonly projectId: string; readonly resources: readonly ProjectResource[] },
  runtimes: readonly RuntimeDevice[],
): HandoffDestination[] {
  const { source } = selection;
  const host = handoffSourceHost(source, runtimes);
  if (!host) return [];
  const move = selection.intent === "move";
  const verified = verifiedMoveCapability(selection.directory);
  const sourceHost = { workspaceId: source.workspaceId, userId: source.userId, daemonId: host.daemonId };
  const selectSender = (capability: string) => {
    const candidates = host.runtimes.filter(
      (runtime) => supports(runtime, capability) && (!move || supports(runtime, verified)),
    );
    return (
      candidates.find(({ id }) => id === source.runtimeId) ??
      findProjectDirectoryRuntime(sourceHost, candidates)
    );
  };
  const localCapability = "workspace-local-handoff-v1";
  const localSender = selectSender(localCapability);
  const remoteSender = selectSender(
    selection.directory ? "workspace-folder-handoff-v1" : "workspace-transfer-download-v1",
  );
  const remoteCapability = selection.directory
    ? "workspace-folder-handoff-v1"
    : "workspace-transfer-receive-v1";
  const eligible = runtimes.filter(
    (runtime) =>
      runtime.status === "online" &&
      (!move || supports(runtime, verified)) &&
      supports(runtime, runtime.daemon_id === host.daemonId ? localCapability : remoteCapability),
  );

  return destination.resources.flatMap((resource) => {
    if (resource.project_id !== destination.projectId || resource.workspace_id !== source.workspaceId)
      return [];
    const ref = projectDirectoryReference(resource);
    if (!ref) return [];
    const sameHost = ref.daemon_id === host.daemonId;
    const sender = sameHost ? localSender : remoteSender;
    if (!sender) return [];
    const sameRoot =
      sameHost && source.rootPath.replace(/[\\/]+$/, "") === ref.local_path.replace(/[\\/]+$/, "");
    if (move && (resource.id === source.resourceId || sameRoot)) return [];
    const peer = findProjectDirectoryRuntime(
      {
        workspaceId: source.workspaceId,
        userId: source.userId,
        daemonId: ref.daemon_id,
      },
      eligible,
    );
    if (!peer) return [];

    return [
      {
        projectId: destination.projectId,
        resourceId: resource.id,
        runtimeId: peer.id,
        sourceRuntimeId: sender.id,
        rootPath: ref.local_path,
        label: resource.label || ref.label || ref.local_path,
        runtimeLabel: peer.custom_name?.trim() || peer.name,
        cancellable: !sameHost,
      },
    ];
  });
}
