"use client";

import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@multica/core/api";
import { paths } from "@multica/core/paths";
import type { TestDevice } from "@multica/core/types/test-device";
import { Button } from "@multica/ui/components/ui/button";
import { Label } from "@multica/ui/components/ui/label";
import { useLocale, useT } from "../../i18n";
import { AppLink } from "../../navigation";
import { TestDeviceAccess } from "./test-device-access";

const platforms = { windows: "Windows", macos: "macOS", ios: "iOS", android: "Android", linux: "Linux" };

function deviceType(kind: TestDevice["kind"]) {
  switch (kind) {
    case "simulator":
    case "virtual_machine":
      return "virtual";
    default:
      return kind;
  }
}

export function WorkspaceTestDevices({ workspaceId, workspaceSlug, scanRuntimeId, localRuntimeId }: {
  readonly workspaceId: string;
  readonly workspaceSlug: string;
  readonly scanRuntimeId?: string;
  readonly localRuntimeId?: string;
}) {
  const { t } = useT("settings");
  const [open, setOpen] = useState(false);
  const [platform, setPlatform] = useState("");
  const [type, setType] = useState("");
  const lastScannedRuntime = useRef<string | undefined>(undefined);
  const client = useQueryClient();
  const key = ["workspaces", workspaceId, "test-devices"];
  const refreshDevices = () => client.invalidateQueries({ queryKey: key });
  const applySavedDevice = async (saved?: TestDevice) => {
    if (saved) {
      await client.cancelQueries({ queryKey: key });
      client.setQueryData<TestDevice[]>(key, (devices) => devices?.map((device) => {
        if (device.id !== saved.id || device.policy_revision > saved.policy_revision) return device;
        return {
          ...device, name: saved.name, registered: saved.registered,
          policy: saved.policy, policy_revision: saved.policy_revision,
        };
      }));
    }
    await refreshDevices();
  };
  const query = useQuery({
    queryKey: key, queryFn: ({ signal }) => api.listTestDevices(workspaceId, signal), enabled: open, retry: false,
    refetchInterval: open ? 15000 : false,
  });
  const { mutate: scan, isPending: scanning, error: scanError, variables: scannedRuntime } = useMutation({
    mutationFn: (runtimeId: string) => api.discoverTestDevices(workspaceId, runtimeId),
    onSuccess: refreshDevices,
  });
  useEffect(() => {
    if (!open || !scanRuntimeId) {
      lastScannedRuntime.current = undefined;
      return;
    }
    if (!scanning && lastScannedRuntime.current !== scanRuntimeId) {
      lastScannedRuntime.current = scanRuntimeId;
      scan(scanRuntimeId);
    }
  }, [open, scanRuntimeId, scan, scanning]);

  const added = new Map<string, TestDevice[]>();
  const available = new Map<string, TestDevice[]>();
  for (const device of query.data ?? []) {
    if (platform && device.platform !== platform) continue;
    if (type && deviceType(device.kind) !== type) continue;
    const groups = device.registered ? added : available;
    const group = groups.get(device.runtime_id);
    if (group) group.push(device);
    else groups.set(device.runtime_id, [device]);
  }
  const error = query.error ?? (scannedRuntime === scanRuntimeId ? scanError : null);

  return <details className="rounded-lg border p-3" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary className="cursor-pointer text-body font-medium">{t(($) => $.test_devices.title)}</summary>
    {open && <div className="mt-3 space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="outline" disabled={!scanRuntimeId || scanning} aria-busy={scanning} onClick={() => {
          if (scanRuntimeId) scan(scanRuntimeId);
        }}>{t(($) => scanning ? $.test_devices.scanning : $.test_devices.scan)}</Button>
        {scanRuntimeId && <Button size="sm" variant="outline" render={<AppLink href={paths.workspace(workspaceSlug).runtimes()} />} nativeButton={false}>{t(($) => $.test_devices.manage_hosts)}</Button>}
      </div>
      {error && <p role="alert" className="break-words text-body text-destructive">{error.message}</p>}
      {query.isError && <Button variant="outline" size="sm" onClick={() => void query.refetch()}>{t(($) => $.sandbox_testing.detect)}</Button>}
      {(query.isPending || scanning) && <p role="status" className="sr-only">{t(($) => scanning ? $.test_devices.scanning : $.test_devices.loading)}</p>}
      {query.isPending && <p aria-hidden="true" className="text-caption text-muted-foreground">{t(($) => $.test_devices.loading)}</p>}
      {query.data && <>
        <div className="flex flex-wrap gap-3">
          <Label className="grid gap-1.5">
            {t(($) => $.test_devices.platform_filter)}
            <select className="h-8 rounded-md border bg-background px-2 text-body" value={platform} onChange={(event) => setPlatform(event.currentTarget.value)}>
              <option value="">{t(($) => $.test_devices.all_platforms)}</option>
              {Object.entries(platforms).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              <option value="unknown">{t(($) => $.test_devices.kind.unknown)}</option>
            </select>
          </Label>
          <Label className="grid gap-1.5">
            {t(($) => $.test_devices.type_filter)}
            <select className="h-8 rounded-md border bg-background px-2 text-body" value={type} onChange={(event) => setType(event.currentTarget.value)}>
              <option value="">{t(($) => $.test_devices.all_types)}</option>
              <option value="physical">{t(($) => $.test_devices.kind.physical)}</option>
              <option value="virtual">{t(($) => $.test_devices.virtual_type)}</option>
              <option value="desktop">{t(($) => $.test_devices.kind.desktop)}</option>
              <option value="unknown">{t(($) => $.test_devices.kind.unknown)}</option>
            </select>
          </Label>
        </div>
        {[
          { registered: false, title: t(($) => $.test_devices.available), groups: available },
          { registered: true, title: t(($) => $.test_devices.added), groups: added },
        ].map(({ registered, title, groups }) => <section key={title} aria-label={title} className="space-y-2">
          <h3 className="text-body font-medium">{title}</h3>
          {groups.size === 0 && (registered || (!scanning && !error)) && <p className="text-caption text-muted-foreground">{t(($) => $.test_devices.empty)}</p>}
          {[...groups].map(([runtimeId, devices]) => <DeviceGroup key={runtimeId} devices={devices}
            local={runtimeId === localRuntimeId} workspaceId={workspaceId} workspaceSlug={workspaceSlug} onSaved={applySavedDevice} />)}
        </section>)}
      </>}
    </div>}
  </details>;
}

function DeviceGroup({ devices, local, workspaceId, workspaceSlug, onSaved }: {
  readonly devices: TestDevice[];
  readonly local: boolean;
  readonly workspaceId: string;
  readonly workspaceSlug: string;
  readonly onSaved: (saved?: TestDevice) => Promise<void>;
}) {
  const { t } = useT("settings");
  const locale = useLocale();
  const runtimeName = devices[0]?.runtime_name;
  return <section className="space-y-2" aria-label={runtimeName}>
    <h4 className="break-words text-caption font-medium">{runtimeName}{local ? ` · ${t(($) => $.test_devices.local_host)}` : ""}</h4>
    <ul className="space-y-2">
      {devices.map((device) => <li key={device.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2">
        <div className="min-w-0 break-words">
          <p className="text-body font-medium">{device.name}</p>
          <p className="text-caption text-muted-foreground">{device.platform === "unknown" ? t(($) => $.test_devices.kind.unknown) : platforms[device.platform]} · {t(($) => $.test_devices.kind[device.kind])} · {t(($) => $.test_devices.presence[device.presence])}{device.busy ? ` · ${t(($) => $.test_devices.busy)}` : ""}</p>
          {!device.driver_ready && (device.presence === "online" || device.presence === "on_demand") && <p className="text-caption text-muted-foreground">{t(($) => $.test_devices.driver_pending)}</p>}
          {device.last_online_at && <p className="text-caption text-muted-foreground">{t(($) => $.test_devices.last_online, { time: new Date(device.last_online_at).toLocaleString(locale) })}</p>}
        </div>
        {device.can_manage && <TestDeviceAccess device={device} workspaceId={workspaceId} workspaceSlug={workspaceSlug} onSaved={onSaved} />}
      </li>)}
    </ul>
  </section>;
}
