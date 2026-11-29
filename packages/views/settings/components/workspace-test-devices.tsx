"use client";

import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@multica/core/api";
import { paths } from "@multica/core/paths";
import type { TestDevice } from "@multica/core/types/test-device";
import { Button } from "@multica/ui/components/ui/button";
import { useLocale, useT } from "../../i18n";
import { AppLink } from "../../navigation";
import { TestDeviceAccess } from "./test-device-access";

export function WorkspaceTestDevices({ workspaceId, workspaceSlug, scanRuntimeId, localRuntimeId }: {
  readonly workspaceId: string;
  readonly workspaceSlug: string;
  readonly scanRuntimeId?: string;
  readonly localRuntimeId?: string;
}) {
  const { t } = useT("settings");
  const locale = useLocale();
  const [open, setOpen] = useState(false);
  const client = useQueryClient();
  const key = ["workspaces", workspaceId, "test-devices"];
  const query = useQuery({
    queryKey: key, queryFn: ({ signal }) => api.listTestDevices(workspaceId, signal), enabled: open, retry: false,
    refetchInterval: open ? 15000 : false,
  });
  const scan = useMutation({
    mutationFn: (runtimeId: string) => api.discoverTestDevices(workspaceId, runtimeId),
    onSuccess: (devices) => client.setQueryData(key, devices),
  });
  const groups = useMemo(() => {
    const grouped = new Map<string, TestDevice[]>();
    for (const device of query.data ?? []) {
      const group = grouped.get(device.runtime_id);
      if (group) group.push(device);
      else grouped.set(device.runtime_id, [device]);
    }
    return [...grouped.values()];
  }, [query.data]);
  const error = query.error ?? scan.error;

  return <details className="rounded-lg border p-3" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary className="cursor-pointer text-body font-medium">{t(($) => $.test_devices.title)}</summary>
    {open && <div className="mt-3 space-y-3" aria-busy={query.isPending || scan.isPending}>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="outline" disabled={!scanRuntimeId || scan.isPending} onClick={() => {
          if (scanRuntimeId && !scan.isPending) scan.mutate(scanRuntimeId);
        }}>{t(($) => scan.isPending ? $.test_devices.scanning : $.test_devices.scan)}</Button>
        {scanRuntimeId && <Button size="sm" variant="outline" render={<AppLink href={paths.workspace(workspaceSlug).runtimes()} />} nativeButton={false}>{t(($) => $.test_devices.manage_hosts)}</Button>}
      </div>
      {error && <p role="alert" className="break-words text-body text-destructive">{error.message}</p>}
      {query.isError && <Button variant="outline" size="sm" onClick={() => void query.refetch()}>{t(($) => $.sandbox_testing.detect)}</Button>}
      {query.isPending && <p role="status" className="text-caption text-muted-foreground">{t(($) => $.test_devices.loading)}</p>}
      {query.isSuccess && groups.length === 0 && <p className="text-caption text-muted-foreground">{t(($) => $.test_devices.empty)}</p>}
      {groups.map((group) => {
        const runtime = group[0];
        if (!runtime) return null;
        return <section key={runtime.runtime_id} className="space-y-2" aria-label={runtime.runtime_name}>
          <h3 className="break-words text-caption font-medium">{runtime.runtime_name}{runtime.runtime_id === localRuntimeId ? ` · ${t(($) => $.test_devices.local_host)}` : ""}</h3>
          <ul className="space-y-2">
            {group.map((device) => <li key={device.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2">
              <div className="min-w-0 break-words">
                <p className="text-body font-medium">{device.name}</p>
                <p className="text-caption text-muted-foreground">{device.platform} · {t(($) => $.test_devices.kind[device.kind])} · {t(($) => $.test_devices.presence[device.presence])}{device.busy ? ` · ${t(($) => $.test_devices.busy)}` : ""}</p>
                {!device.driver_ready && (device.presence === "online" || device.presence === "on_demand") && <p className="text-caption text-muted-foreground">{t(($) => $.test_devices.driver_pending)}</p>}
                {device.last_online_at && <p className="text-caption text-muted-foreground">{t(($) => $.test_devices.last_online, { time: new Date(device.last_online_at).toLocaleString(locale) })}</p>}
              </div>
              {device.can_manage && <TestDeviceAccess device={device} workspaceId={workspaceId} workspaceSlug={workspaceSlug}
                onSaved={(devices) => client.setQueryData(key, devices)} />}
            </li>)}
          </ul>
        </section>;
      })}
    </div>}
  </details>;
}
