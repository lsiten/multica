"use client";

import { Checkbox } from "@multica/ui/components/ui/checkbox";
import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { api } from "@multica/core/api";
import {
  testDeviceOperations, testDevicePrincipalKinds, type TestDevice, type TestDeviceGrant,
  type TestDevicePrincipalKind, type TestDeviceUpdate,
} from "@multica/core/types/test-device";
import { Button } from "@multica/ui/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@multica/ui/components/ui/dialog";
import { Input } from "@multica/ui/components/ui/input";
import { Label } from "@multica/ui/components/ui/label";
import { useT } from "../../i18n";

type DraftGrant = {
  readonly key: string;
  readonly kind: TestDevicePrincipalKind;
  readonly id: string;
  readonly applications: string;
  readonly operations: TestDeviceGrant["operations"];
};

type DeviceAccessProps = {
  readonly device: TestDevice;
  readonly workspaceId: string;
  readonly workspaceSlug: string;
  readonly onSaved: (saved?: TestDevice) => Promise<void>;
};

export function TestDeviceAccess(props: DeviceAccessProps) {
  return props.device.registered
    ? <ManageTestDevice {...props} />
    : <QuickAddTestDevice {...props} />;
}

function QuickAddTestDevice({ device, workspaceId, onSaved }: DeviceAccessProps) {
  const { t } = useT("settings");
  const add = useMutation({
    mutationFn: () => api.updateTestDevice(workspaceId, device.id, {
      name: device.name,
      registered: true,
      expected_revision: device.policy_revision,
      policy: { allow_automatic: false, requires_confirmation: true, grants: [] },
    }),
    onSuccess: async (devices) => {
      await onSaved(devices.find((item) => item.id === device.id));
      toast.success(t(($) => $.test_devices.add_success, { name: device.name }));
    },
    onError: async (error) => {
      toast.error(error.message);
      await onSaved();
    },
  });
  return <Button size="sm" disabled={add.isPending} aria-busy={add.isPending} onClick={() => add.mutate()}>
    {t(($) => $.test_devices.add)}
  </Button>;
}

function ManageTestDevice(props: DeviceAccessProps) {
  const { t } = useT("settings");
  const [open, setOpen] = useState(false);
  const save = useMutation({
    mutationFn: (input: TestDeviceUpdate) => api.updateTestDevice(props.workspaceId, props.device.id, input),
    onSuccess: async (devices) => {
      await props.onSaved(devices.find((item) => item.id === props.device.id));
      setOpen(false);
    },
  });
  const action = t(($) => $.test_devices.manage);
  return <Dialog open={open} onOpenChange={(next) => {
    if (save.isPending) return;
    if (next) save.reset();
    setOpen(next);
  }}>
    <DialogTrigger render={<Button size="sm" variant="outline" />}>{action}</DialogTrigger>
    <DialogContent className="max-h-[85%] overflow-y-auto">
      <DialogHeader>
        <DialogTitle>{action}</DialogTitle>
        <DialogDescription>{t(($) => $.test_devices.access_help, { name: props.device.name })}</DialogDescription>
      </DialogHeader>
      {open && <DeviceAccessForm {...props} pending={save.isPending} error={save.error?.message} onSave={(input) => save.mutate(input)} />}
    </DialogContent>
  </Dialog>;
}

function DeviceAccessForm({ device, workspaceId, workspaceSlug, pending, error, onSave }: DeviceAccessProps & {
  readonly pending: boolean;
  readonly error: string | undefined;
  readonly onSave: (input: TestDeviceUpdate) => void;
}) {
  const { t } = useT("settings");
  const [grants, setGrants] = useState<DraftGrant[]>(() => (device.policy?.grants ?? []).map((grant, index) => ({
    key: String(index), kind: grant.principal.kind, id: grant.principal.id, applications: grant.applications.join(", "), operations: grant.operations,
  })));
  const [revision] = useState(device.policy_revision);
  const directory = useQuery({
    queryKey: ["workspaces", workspaceId, "test-device-principals"],
    queryFn: async () => {
      const [members, agents, projects] = await Promise.all([
        api.listMembers(workspaceId), api.listAgents({ workspace_id: workspaceId }, workspaceSlug), api.listProjects(undefined, workspaceSlug),
      ]);
      return {
        member: members.map((member) => ({ id: member.id, name: member.name || member.email })),
        agent: agents.map((agent) => ({ id: agent.id, name: agent.name })),
        project: projects.projects.map((project) => ({ id: project.id, name: project.title })),
      };
    },
    retry: false,
  });
  const updateGrant = (key: string, change: Partial<DraftGrant>) => setGrants((items) => items.map((item) => item.key === key ? { ...item, ...change } : item));
  return <form className="space-y-3" onSubmit={(event) => {
    event.preventDefault();
    if (pending) return;
    const fields = new FormData(event.currentTarget);
    onSave({
      name: String(fields.get("name") ?? "").trim(), registered: fields.get("registered") === "on", expected_revision: revision,
      policy: {
        allow_automatic: fields.get("automatic") === "on", requires_confirmation: fields.get("confirmation") === "on",
        grants: grants.map((grant) => ({
          principal: { kind: grant.kind, id: grant.id }, applications: grant.applications.split(",").map((app) => app.trim()).filter(Boolean),
          operations: grant.operations,
        })),
      },
    });
  }}>
    <Label className="grid gap-1.5">{t(($) => $.test_devices.name)}<Input name="name" defaultValue={device.name} maxLength={180} disabled={pending} /></Label>
    <Label className="flex items-center gap-2"><Checkbox value="on" name="registered" defaultChecked disabled={pending} />{t(($) => $.test_devices.registered)}</Label>
    <Label className="flex items-center gap-2"><Checkbox value="on" name="automatic" defaultChecked={device.policy?.allow_automatic} disabled={pending} />{t(($) => $.test_devices.automatic)}</Label>
    <Label className="flex items-center gap-2"><Checkbox value="on" name="confirmation" defaultChecked={device.policy?.requires_confirmation} disabled={pending} />{t(($) => $.test_devices.confirmation)}</Label>
    {directory.error && <p role="alert" className="break-words text-caption text-destructive">{directory.error.message}</p>}
    {grants.map((grant) => {
      const choices = directory.data?.[grant.kind] ?? [];
      return <div key={grant.key} className="space-y-2 rounded-lg border p-2">
        <div className="grid gap-2 sm:grid-cols-2">
          <Label className="grid gap-1.5">{t(($) => $.test_devices.principal_kind)}
            <select className="min-w-0 rounded-md border bg-background p-2" value={grant.kind} disabled={pending} onChange={(event) => {
              const kind = testDevicePrincipalKinds.find((item) => item === event.currentTarget.value);
              if (kind) updateGrant(grant.key, { kind, id: "" });
            }}>{testDevicePrincipalKinds.map((kind) => <option key={kind} value={kind}>{t(($) => $.test_devices.principal[kind])}</option>)}</select>
          </Label>
          <Label className="grid gap-1.5">{t(($) => $.test_devices.principal[grant.kind])}
            <select className="min-w-0 rounded-md border bg-background p-2" value={grant.id} required disabled={pending} onChange={(event) => updateGrant(grant.key, { id: event.currentTarget.value })}>
              <option value="">{t(($) => $.test_devices.select_principal)}</option>
              {grant.id && !choices.some((choice) => choice.id === grant.id) && <option value={grant.id}>{grant.id}</option>}
              {choices.map((choice) => <option key={choice.id} value={choice.id}>{choice.name}</option>)}
            </select>
          </Label>
        </div>
        <Label className="grid gap-1.5">{t(($) => $.test_devices.applications)}<Input value={grant.applications} required disabled={pending} onChange={(event) => updateGrant(grant.key, { applications: event.currentTarget.value })} /></Label>
        <fieldset className="flex flex-wrap gap-x-3 gap-y-1" disabled={pending}>
          <legend className="text-caption">{t(($) => $.test_devices.operations)}</legend>
          {testDeviceOperations.map((operation) => <Label className="flex items-center gap-1.5 text-caption" key={operation}>
            <Checkbox checked={grant.operations.includes(operation)} onCheckedChange={(checked) => updateGrant(grant.key, {
              operations: checked ? [...grant.operations, operation] : grant.operations.filter((item) => item !== operation),
            })} />{t(($) => $.test_devices.operation[operation])}
          </Label>)}
        </fieldset>
        <Button type="button" size="xs" variant="ghost" disabled={pending} onClick={() => setGrants((items) => items.filter((item) => item.key !== grant.key))}>{t(($) => $.test_devices.remove_grant)}</Button>
      </div>;
    })}
    <Button type="button" size="sm" variant="outline" disabled={pending || !directory.isSuccess || grants.length >= 128} onClick={() => setGrants((items) => [...items, {
      key: crypto.randomUUID(), kind: "agent", id: "", applications: "", operations: [],
    }])}>{t(($) => $.test_devices.add_grant)}</Button>
    {error && <p role="alert" className="break-words text-body text-destructive">{error}</p>}
    <DialogFooter>
      <DialogClose render={<Button type="button" variant="outline" disabled={pending} />}>{t(($) => $.sandbox_testing.cancel)}</DialogClose>
      <Button type="submit" disabled={pending || grants.some((grant) => grant.operations.length === 0)} aria-busy={pending}>{t(($) => $.environments.policy.save)}</Button>
    </DialogFooter>
  </form>;
}
