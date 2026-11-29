"use client";

import { useState } from "react";
import type { DeviceDependencyStatus, InstallableDeviceDependency } from "@multica/core/types/sandbox-test-environment";
import { Button } from "@multica/ui/components/ui/button";
import {
  Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger,
} from "@multica/ui/components/ui/dialog";
import { useT } from "../../i18n";

export function DeviceEnvironmentDependencies({
  entries, disabled, onInstall, onPermissions,
}: {
  readonly entries: readonly DeviceDependencyStatus[];
  readonly disabled: boolean;
  readonly onInstall: (dependency: InstallableDeviceDependency) => Promise<unknown>;
  readonly onPermissions: () => void;
}) {
  const { t } = useT("settings");
  if (!entries.length) return null;
  return <section aria-label={t(($) => $.device_environment.drivers)} className="space-y-2">
    <h3 className="text-body font-medium">{t(($) => $.device_environment.drivers)}</h3>
    <ul className="space-y-2">
      {entries.map((entry) => {
        const dependency = entry.dependency;
        const label = t(($) => $.device_environment.dependencies[dependency]);
        const guidance = dependency === "xcode" ? t(($) => $.device_environment.xcode_required)
          : dependency === "android_sdk" ? t(($) => $.device_environment.sdk_required) : undefined;
        return <li key={dependency} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <div className="min-w-0">
            <div className="text-caption">
              <span>{label}</span>
              <span className="text-muted-foreground"> · {t(($) => $.device_environment.status[entry.status])}</span>
            </div>
            {entry.status === "missing" && guidance && <p className="text-caption text-muted-foreground">{guidance}</p>}
          </div>
          {entry.permissions && <Button type="button" variant="outline" size="xs" disabled={disabled} onClick={onPermissions}>
            {t(($) => $.device_environment.permissions)}
          </Button>}
          {entry.can_install && dependency !== "xcode" && dependency !== "android_sdk" &&
            <DeviceInstallButton label={label} dependency={dependency} start={entry.status === "installed"} disabled={disabled} onConfirm={() => onInstall(dependency)} />}
        </li>;
      })}
    </ul>
  </section>;
}

function DeviceInstallButton({ label, dependency, start, disabled, onConfirm }: {
  readonly label: string;
  readonly dependency: InstallableDeviceDependency;
  readonly start: boolean;
  readonly disabled: boolean;
  readonly onConfirm: () => Promise<unknown>;
}) {
  const { t } = useT("settings");
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const installLabel = t(($) => start ? $.device_environment.start_dependency : $.device_environment.install_dependency, { dependency: label });
  const usesNode = dependency === "mobile" || dependency.startsWith("appium_");
  const description = t(($) => start ? $.device_environment.start_description
    : usesNode ? $.device_environment.install_description : $.device_environment.download_description);
  const action = t(($) => start ? $.device_environment.start : $.device_environment.install);
  return <Dialog open={open} onOpenChange={(next) => {
    if (pending) return;
    if (next) setError(undefined);
    setOpen(next);
  }}>
    <DialogTrigger render={<Button variant="outline" size="xs" disabled={disabled} aria-label={installLabel} />}>
      {action}
    </DialogTrigger>
    <DialogContent>
      <DialogHeader>
        <DialogTitle>{installLabel}</DialogTitle>
        <DialogDescription>{description}</DialogDescription>
      </DialogHeader>
      {error && <p role="alert" className="break-words text-body text-destructive">{error}</p>}
      <DialogFooter>
        <DialogClose render={<Button variant="outline" disabled={pending} />}>{t(($) => $.sandbox_testing.cancel)}</DialogClose>
        <Button disabled={pending || disabled} aria-busy={pending} onClick={() => {
          if (disabled || pending) return;
          setPending(true);
          setError(undefined);
          void onConfirm().then(
            () => setOpen(false),
            (failure: unknown) => setError(failure instanceof Error ? failure.message : t(($) => $.device_environment.install_failed)),
          ).finally(() => setPending(false));
        }}>{pending ? t(($) => $.sandbox_testing.detecting) : action}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
