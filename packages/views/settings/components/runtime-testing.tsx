"use client";

import { paths } from "@multica/core/paths";
import { Button } from "@multica/ui/components/ui/button";
import { useT } from "../../i18n";
import { AppLink } from "../../navigation";
import { RuntimeVoiceReadiness } from "./runtime-voice-readiness";
import { RuntimeSandboxTesting } from "./runtime-sandbox-testing";
import { WorkspaceTestDevices } from "./workspace-test-devices";

import type { EnvironmentRuntime } from "@multica/core/types/environment-operations";

export function RuntimeTesting({
  workspaceId,
  workspaceSlug,
  selected,
  local,
}: {
  workspaceId: string;
  workspaceSlug: string;
  selected?: EnvironmentRuntime;
  local?: EnvironmentRuntime;
}) {
  const { t } = useT("settings");
  return (
    <div className="space-y-4">
      {selected?.status === "online" ? (
        <RuntimeSandboxTesting key={selected.id} workspaceId={workspaceId} runtimeId={selected.id} />
      ) : (
        <section className="space-y-2 rounded-lg border p-3">
          <h3 className="text-body font-medium">{t(($) => $.device_environment.title)}</h3>
          <p className="text-caption text-muted-foreground">
            {t(($) => (selected ? $.environments.runtime_offline : $.sandbox_testing.runtime_required))}
          </p>
          <Button
            size="sm"
            variant="outline"
            render={<AppLink href={paths.workspace(workspaceSlug).runtimes()} />}
            nativeButton={false}
          >
            {t(($) => $.test_devices.manage_hosts)}
          </Button>
        </section>
      )}
      {selected && (
        <RuntimeVoiceReadiness
          workspaceId={workspaceId}
          runtimeId={selected.id}
          online={selected.status === "online"}
        />
      )}
      <WorkspaceTestDevices
        workspaceId={workspaceId}
        workspaceSlug={workspaceSlug}
        scanRuntimeId={selected?.status === "online" ? selected.id : undefined}
        localRuntimeId={local?.id}
      />
    </div>
  );
}
