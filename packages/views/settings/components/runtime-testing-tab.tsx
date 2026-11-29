"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "@multica/core/api";
import { useAuthStore } from "@multica/core/auth";
import { paths, useCurrentWorkspace } from "@multica/core/paths";
import { Button } from "@multica/ui/components/ui/button";
import { useT } from "../../i18n";
import { AppLink } from "../../navigation";
import { useLocalDaemonStatus } from "../../platform/use-local-daemon-status";
import { RuntimeEnvironmentPicker } from "./runtime-environment-picker";
import { RuntimeVoiceReadiness } from "./runtime-voice-readiness";
import { RuntimeSandboxTesting } from "./runtime-sandbox-testing";
import { SettingsTab } from "./settings-layout";
import { WorkspaceTestDevices } from "./workspace-test-devices";

export function RuntimeTestingTab() {
  const { t } = useT("settings");
  const workspace = useCurrentWorkspace();
  const userId = useAuthStore((state) => state.user?.id);
  return <SettingsTab title={t(($) => $.environments.title)} scope="workspace">
    {workspace && userId && <RuntimeTesting key={`${userId}:${workspace.id}`} workspaceId={workspace.id} workspaceSlug={workspace.slug} userId={userId} />}
  </SettingsTab>;
}

function RuntimeTesting({ workspaceId, workspaceSlug, userId }: { readonly workspaceId: string; readonly workspaceSlug: string; readonly userId: string }) {
  const { t } = useT("settings");
  const { daemonId } = useLocalDaemonStatus();
  const [selection, setSelection] = useState<string | null>(null);
  const available = useQuery({
    queryKey: ["workspaces", workspaceId, "runtime-environments", userId, "runtimes"],
    queryFn: () => api.listEnvironmentRuntimes(workspaceId, workspaceSlug), retry: false, refetchInterval: 15000,
  });
  const runtimes = (available.data ?? []).filter((runtime) => runtime.owner_id === userId && runtime.workspace_id === workspaceId);
  const local = daemonId ? runtimes.find((runtime) => runtime.daemon_id === daemonId && runtime.status === "online") : undefined;
  const selected = selection === null
    ? local ?? runtimes.find((runtime) => runtime.status === "online")
    : runtimes.find((runtime) => runtime.id === selection);
  return <div className="space-y-4">
    {available.isError && <p role="alert" className="break-words text-body text-destructive">{available.error.message}</p>}
    <RuntimeEnvironmentPicker runtimes={runtimes} runtimeId={selected?.id ?? ""} disabled={available.isPending} onChange={setSelection} />
    {selected?.status === "online" ? <RuntimeSandboxTesting key={selected.id} workspaceId={workspaceId} runtimeId={selected.id} /> :
      <section className="space-y-2 rounded-lg border p-3">
        <h3 className="text-body font-medium">{t(($) => $.device_environment.title)}</h3>
        <p className="text-caption text-muted-foreground">{t(($) => selected ? $.environments.runtime_offline : $.sandbox_testing.runtime_required)}</p>
        <Button size="sm" variant="outline" render={<AppLink href={paths.workspace(workspaceSlug).runtimes()} />} nativeButton={false}>{t(($) => $.test_devices.manage_hosts)}</Button>
      </section>}
    {selected && <RuntimeVoiceReadiness workspaceId={workspaceId} runtimeId={selected.id} online={selected.status === "online"} />}
    <WorkspaceTestDevices workspaceId={workspaceId} workspaceSlug={workspaceSlug}
      scanRuntimeId={selected?.status === "online" ? selected.id : undefined} localRuntimeId={local?.id} />
  </div>;
}
