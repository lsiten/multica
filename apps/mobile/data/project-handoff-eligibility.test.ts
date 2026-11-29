// @vitest-environment node
import type { ProjectResource, RuntimeDevice } from "@multica/core/types";
import { expect, it } from "vitest";
import { projectHandoffDestinations, type HandoffSelection } from "./project-handoff";

const file = {
  source: { workspaceId: "ws", workspaceSlug: "ws", userId: "owner", projectId: "one",
    runtimeId: "source", resourceId: "first", rootPath: "/fixture/first" },
  fileId: "file", path: "notes.txt", directory: false, intent: "copy",
} as const satisfies HandoffSelection;
const resource = {
  id: "second", workspace_id: "ws", project_id: "two", resource_type: "local_directory",
  resource_ref: { local_path: "/fixture/second", daemon_id: "second-host" },
  label: null, position: 0, created_at: "", created_by: null,
} as const satisfies ProjectResource;

function device(r: { readonly id: string; readonly daemonId: string; readonly capabilities: readonly string[]; readonly owner?: string }): RuntimeDevice {
  return {
    id: r.id, workspace_id: "ws", daemon_id: r.daemonId, name: "runtime", runtime_mode: "local", provider: "",
    launch_header: "", status: "online", device_info: "", visibility: "public", owner_id: r.owner ?? "owner",
    metadata: { capabilities: r.capabilities }, last_seen_at: null, created_at: "", updated_at: "",
  };
}

it("requires actor ownership and both sides' file or Move capabilities", () => {
  const download = "workspace-transfer-download-v1";
  const receive = "workspace-transfer-receive-v1";
  const verification = "workspace-verified-move-v1";
  const destination = { projectId: "two", resources: [resource] };
  const source = device({ id: "source", daemonId: "first-host", capabilities: [download, verification] });
  const old = device({ id: "destination", daemonId: "second-host", capabilities: [receive] });
  const changedOwner = { ...old, owner_id: "other" };

  expect(projectHandoffDestinations(file, destination, [source, changedOwner])).toEqual([]);
  expect(projectHandoffDestinations(file, destination, [source, old])).toHaveLength(1);
  expect(projectHandoffDestinations({ ...file, intent: "move" }, destination, [source, old])).toEqual([]);
  const supported = { ...old, metadata: { capabilities: [receive, verification] } };
  expect(projectHandoffDestinations({ ...file, intent: "move" }, destination, [source, supported])).toHaveLength(1);
});

it("copies folders across a host only with paired folder capability or on the same host with local capability", () => {
  const folder = { ...file, directory: true };
  const capability = "workspace-folder-handoff-v1";
  const local = "workspace-local-handoff-v1";
  const source = device({ id: "source", daemonId: "first-host", capabilities: [capability, local] });
  const cross = device({ id: "destination", daemonId: "second-host", capabilities: [capability] });
  const old = { ...cross, metadata: { capabilities: ["workspace-transfer-receive-v1"] } };
  const destination = { projectId: "two", resources: [resource] };
  const same = { projectId: "two", resources: [{ ...resource, resource_ref: { ...resource.resource_ref, daemon_id: "first-host" } }] };

  expect(projectHandoffDestinations(folder, destination, [source, old])).toEqual([]);
  expect(projectHandoffDestinations(folder, destination, [source, cross])).toHaveLength(1);
  expect(projectHandoffDestinations(folder, same, [source])).toMatchObject([{ cancellable: false }]);
  expect(projectHandoffDestinations({ ...folder, intent: "move" }, destination, [source, cross])).toEqual([]);
});

it("prepares folder Move only when both runtimes support verified folder moves and the copy path", () => {
  const folder = { ...file, directory: true, intent: "move" } as const;
  const verified = "workspace-verified-folder-move-v1";
  const cross = "workspace-folder-handoff-v1";
  const local = "workspace-local-handoff-v1";
  const sender = device({ id: "source", daemonId: "first-host", capabilities: [verified, cross, local] });
  const other = device({ id: "destination", daemonId: "second-host", capabilities: [verified, cross] });
  const old = { ...other, metadata: { capabilities: [cross, "workspace-verified-move-v1"] } };
  const noCopy = { ...other, metadata: { capabilities: [verified] } };
  const destination = { projectId: "two", resources: [resource] };
  const same = { projectId: "two", resources: [{ ...resource, resource_ref: { ...resource.resource_ref, daemon_id: "first-host" } }] };

  expect(projectHandoffDestinations(folder, destination, [sender, old])).toEqual([]);
  expect(projectHandoffDestinations(folder, destination, [sender, noCopy])).toEqual([]);
  expect(projectHandoffDestinations(folder, destination, [sender, other])).toHaveLength(1);
  expect(projectHandoffDestinations(folder, same, [sender])).toMatchObject([{ cancellable: false }]);
});

it.each(["local copy", "local move", "remote move"] as const)(
  "selects an eligible runtime when the newest alias cannot perform a %s",
  (operation) => {
    const local = "workspace-local-handoff-v1";
    const receive = "workspace-transfer-receive-v1";
    const move = "workspace-verified-move-v1";
    const sameDaemon = operation !== "remote move";
    const daemonId = sameDaemon ? "first-host" : "second-host";
    const target = {
      projectId: "two",
      resources: [{ ...resource, resource_ref: { ...resource.resource_ref, daemon_id: daemonId } }],
    };
    const source = device({ id: "source", daemonId: "first-host",
      capabilities: [local, "workspace-transfer-download-v1", move] });
    const eligible = {
      ...device({ id: "eligible", daemonId, capabilities: [sameDaemon ? local : receive, move] }),
      last_seen_at: "2026-10-01T00:00:00Z",
    };
    const incompatible = {
      ...device({ id: "incompatible", daemonId, capabilities: operation === "local copy" ? [] : [sameDaemon ? local : receive] }),
      last_seen_at: "2026-10-02T00:00:00Z",
    };
    const selection = { ...file, intent: operation === "local copy" ? "copy" as const : "move" as const };

    expect(projectHandoffDestinations(selection, target, [source, eligible, incompatible])).toMatchObject([
      { runtimeId: eligible.id, cancellable: !sameDaemon },
    ]);
  },
);

it("selects the file sender for each target without crossing the source daemon or owner", () => {
  const local = "workspace-local-handoff-v1";
  const browse = device({ id: "source", daemonId: "first-host", capabilities: [] });
  const onHost = device({ id: "local-sender", daemonId: "first-host", capabilities: [local, "workspace-verified-move-v1"] });
  const remote = device({ id: "remote-sender", daemonId: "first-host", capabilities: ["workspace-transfer-download-v1"] });
  const foreign = device({ id: "foreign", daemonId: "first-host", owner: "other", capabilities: [local] });
  const target = device({ id: "destination", daemonId: "second-host", capabilities: ["workspace-transfer-receive-v1"] });
  const runtimes = [browse, onHost, remote, foreign, target];
  const localTarget = { projectId: "two", resources: [{ ...resource, resource_ref: { ...resource.resource_ref, daemon_id: "first-host" } }] };
  const remoteTarget = { projectId: "two", resources: [resource] };

  expect(projectHandoffDestinations({ ...file, intent: "move" }, localTarget, runtimes))
    .toMatchObject([{ sourceRuntimeId: onHost.id, runtimeId: onHost.id, cancellable: false }]);
  expect(projectHandoffDestinations(file, remoteTarget, runtimes))
    .toMatchObject([{ sourceRuntimeId: remote.id, runtimeId: target.id, cancellable: true }]);
  expect(projectHandoffDestinations(file, localTarget, [browse, remote, foreign, target])).toEqual([]);
});
