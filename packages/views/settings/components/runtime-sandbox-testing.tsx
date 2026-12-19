"use client";

import { Checkbox } from "@multica/ui/components/ui/checkbox";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@multica/core/api";
import type { InstallableDeviceDependency, SandboxTestEnvironment } from "@multica/core/types/sandbox-test-environment";
import { Button } from "@multica/ui/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@multica/ui/components/ui/dialog";
import { Input } from "@multica/ui/components/ui/input";
import { Label } from "@multica/ui/components/ui/label";
import { DeviceEnvironmentDependencies } from "./device-environment-dependencies";
import { useLocale, useT } from "../../i18n";

export function RuntimeSandboxTesting({ workspaceId, runtimeId }: { readonly workspaceId: string; readonly runtimeId: string }) {
  const { t } = useT("settings");
  const locale = useLocale();
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const [formVersion, setFormVersion] = useState(0);
  const key = ["workspaces", workspaceId, "runtime-environments", runtimeId, "sandbox-testing"];
  const status = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => api.executeRuntimeSandboxTest(workspaceId, runtimeId, { action: "sandbox_status" }, signal),
    enabled: open,
    retry: false,
    refetchInterval: (query) => query.state.data?.install === "running" || query.state.data?.device_setup?.status === "running" ? 2000 : false,
  });
  const configure = useMutation({
    mutationFn: (form: FormData) => {
      const apiKey = form.get("api_key");
      return api.executeRuntimeSandboxTest(workspaceId, runtimeId, {
        action: "sandbox_configure",
        sandbox: {
          endpoint: String(form.get("endpoint") ?? "").trim(),
          image: String(form.get("image") ?? "").trim(),
          ...(typeof apiKey === "string" && apiKey !== "" ? { api_key: apiKey } : {}),
          use_server_proxy: form.get("use_server_proxy") === "on",
          disabled: form.get("disabled") === "on",
          e2e_disabled: form.get("e2e_disabled") === "on",
          web_origins: String(form.get("web_origins") ?? "").split(",").map((origin) => origin.trim()).filter(Boolean),
        },
      });
    },
    onSuccess: (next) => {
      client.setQueryData(key, next);
      setFormVersion((version) => version + 1);
    },
  });
  const check = useMutation({
    mutationFn: () => api.executeRuntimeSandboxTest(workspaceId, runtimeId, { action: "sandbox_check" }),
    onSuccess: (next) => client.setQueryData(key, next),
  });
  const [installOpen, setInstallOpen] = useState(false);
  const install = useMutation({
    mutationFn: () => api.executeRuntimeSandboxTest(workspaceId, runtimeId, { action: "sandbox_install" }),
    onSuccess: (next) => {
      client.setQueryData(key, next);
      setInstallOpen(false);
      setFormVersion((version) => version + 1);
    },
  });
  const installDevice = useMutation({
    mutationFn: (dependency: InstallableDeviceDependency) =>
      api.executeRuntimeSandboxTest(workspaceId, runtimeId, { action: "device_install", dependency }),
    onSuccess: (next) => client.setQueryData(key, next),
    onError: () => { void status.refetch(); },
  });
  const permissions = useMutation({
    mutationFn: () => api.executeRuntimeSandboxTest(workspaceId, runtimeId, { action: "device_desktop_permissions" }),
    onSuccess: (next) => client.setQueryData(key, next),
  });
  const data = status.data;
  const deviceSetup = data?.device_setup;
  const setupDependency = deviceSetup?.dependency;
  const installing = install.isPending || data?.install === "running";
  const busy = configure.isPending || check.isPending || installing || installDevice.isPending || data?.device_setup?.status === "running" || permissions.isPending || status.isFetching;
  const error = status.error ?? configure.error ?? check.error ?? permissions.error;

  return <details className="rounded-lg border p-3" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary className="cursor-pointer text-body font-medium">{t(($) => $.device_environment.title)}</summary>
    {open && <div className="mt-3 space-y-3" aria-busy={busy}>
      <Button variant="outline" size="sm" disabled={busy} onClick={() => {
        configure.reset();
        check.reset();
        permissions.reset();
        void status.refetch();
      }}>{t(($) => $.sandbox_testing.detect)}</Button>
      {status.isFetching && <p role="status" className="text-caption text-muted-foreground">{t(($) => $.sandbox_testing.detecting)}</p>}
      {error && <p role="alert" className="break-words text-body text-destructive">{error.message}</p>}
      {installing && <p role="status" className="text-caption text-muted-foreground">{t(($) => $.sandbox_testing.installing)}</p>}
      {data?.install === "interrupted" && <p role="status" className="text-caption text-muted-foreground">{t(($) => $.sandbox_testing.install_interrupted)}</p>}
      {data?.install_error && <p role="alert" className="break-words text-body text-destructive">{data.install_error}</p>}
      {data && (data.managed || !data.endpoint) && !!data.docker_memory_bytes && data.docker_memory_bytes < 1536 * 1024 * 1024 &&
        <p className="text-caption text-muted-foreground">{t(($) => $.sandbox_testing.low_memory)}</p>}
      {data?.os === "windows" && data.open_sandbox !== "ready" && data.docker !== "ready" && <p className="text-caption text-muted-foreground">{t(($) => $.sandbox_testing.windows_setup)}</p>}
      {deviceSetup?.status === "running" && setupDependency && <p role="status" className="text-caption text-muted-foreground">
        {t(($) => $.device_environment.installing, { dependency: t(($) => $.device_environment.dependencies[setupDependency]) })}
      </p>}
      {data?.device_setup?.status === "interrupted" && <p role="status" className="text-caption text-muted-foreground">{t(($) => $.sandbox_testing.install_interrupted)}</p>}
      {data?.device_setup?.status === "failed" && <p role="alert" className="break-words text-body text-destructive">{data.device_setup.error || t(($) => $.device_environment.install_failed)}</p>}
      {data && <>
        <DeviceEnvironmentDependencies entries={data.device_dependencies ?? []} disabled={busy}
          onInstall={(dependency) => installDevice.mutateAsync(dependency)}
          onPermissions={() => permissions.mutate()} />
        <h3 className="text-body font-medium">{t(($) => $.sandbox_testing.title)}</h3>
        <dl className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-caption">
          <dt>{t(($) => $.sandbox_testing.docker_engine)}</dt><dd className="break-words">{t(($) => $.sandbox_testing.status[data.docker])}{data.docker_version ? ` · ${data.docker_version}` : ""}</dd>
          <dt>{t(($) => $.sandbox_testing.open_sandbox)}</dt><dd>{t(($) => $.sandbox_testing.status[data.open_sandbox])}</dd>
          <dt>{t(($) => $.sandbox_testing.web_e2e)}</dt><dd>{t(($) => $.sandbox_testing.status[data.e2e])}</dd>
          {data.checked_at && <><dt>{t(($) => $.sandbox_testing.last_check)}</dt><dd>{new Date(data.checked_at).toLocaleString(locale)}</dd></>}
        </dl>
        <SandboxSettingsForm
          key={`${formVersion}:${data.endpoint ?? ""}`}
          status={data}
          disabled={busy}
          onSubmit={(form) => {
            if (busy) return;
            check.reset();
            configure.mutate(form);
          }}
        />
      </>}
      <div className="flex flex-wrap gap-2">

        {data?.open_sandbox === "ready" && !data.e2e_disabled && <Button variant="outline" size="sm" disabled={busy} onClick={() => {
          configure.reset();
          check.mutate();
        }}>{t(($) => check.isPending ? $.sandbox_testing.checking : $.sandbox_testing.check)}</Button>}
        {data && (data.managed || !data.endpoint) && (data.docker === "ready" || data.os === "linux" || data.os === "darwin") && data.open_sandbox !== "ready" && <Dialog open={installOpen} onOpenChange={(next) => {
          if (!install.isPending) setInstallOpen(next);
        }}>
          <DialogTrigger render={<Button variant="outline" size="sm" disabled={busy} />}>{t(($) => $.sandbox_testing.install)}</DialogTrigger>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{t(($) => $.sandbox_testing.install)}</DialogTitle>
              <DialogDescription>{t(($) => $.sandbox_testing.install_description)}</DialogDescription>
            </DialogHeader>
            {install.error && <p role="alert" className="break-words text-body text-destructive">{install.error.message}</p>}
            <DialogFooter>
              <DialogClose render={<Button variant="outline" disabled={install.isPending} />}>{t(($) => $.sandbox_testing.cancel)}</DialogClose>
              <Button disabled={install.isPending} aria-busy={install.isPending} onClick={() => {
                if (!install.isPending) install.mutate();
              }}>{t(($) => install.isPending ? $.sandbox_testing.installing : $.sandbox_testing.install)}</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>}
      </div>
    </div>}
  </details>;
}

function SandboxSettingsForm({ status, disabled, onSubmit }: {
  readonly status: SandboxTestEnvironment;
  readonly disabled: boolean;
  readonly onSubmit: (form: FormData) => void;
}) {
  const { t } = useT("settings");
  return <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); onSubmit(new FormData(event.currentTarget)); }}>
    <div className="grid gap-3 sm:grid-cols-2">
      <Label className="grid gap-1.5">{t(($) => $.sandbox_testing.endpoint)}<Input name="endpoint" type="url" maxLength={2048} defaultValue={status.endpoint} disabled={disabled} /></Label>
      <Label className="grid gap-1.5">{t(($) => $.sandbox_testing.image)}<Input name="image" maxLength={512} defaultValue={status.e2e_image} disabled={disabled} /></Label>
      <Label className="grid gap-1.5 sm:col-span-2">{t(($) => status.has_api_key ? $.sandbox_testing.replace_key : $.sandbox_testing.api_key)}<Input name="api_key" type="password" autoComplete="new-password" maxLength={4096} disabled={disabled} /></Label>
      <Label className="grid gap-1.5 sm:col-span-2">{t(($) => $.sandbox_testing.web_origins)}<Input name="web_origins" placeholder="https://staging.example.com" defaultValue={status.web_origins.join(", ")} disabled={disabled} /></Label>
    </div>
    <Label className="flex items-center gap-2"><Checkbox value="on" name="use_server_proxy" defaultChecked={status.use_server_proxy} disabled={disabled} />{t(($) => $.sandbox_testing.use_server_proxy)}</Label>
    <Label className="flex items-center gap-2"><Checkbox value="on" name="disabled" defaultChecked={status.disabled} disabled={disabled} />{t(($) => $.sandbox_testing.disabled)}</Label>
    <Label className="flex items-center gap-2"><Checkbox value="on" name="e2e_disabled" defaultChecked={status.e2e_disabled} disabled={disabled} />{t(($) => $.sandbox_testing.disable_e2e)}</Label>
    <Button size="sm" type="submit" disabled={disabled}>{t(($) => $.environments.policy.save)}</Button>
  </form>;
}
