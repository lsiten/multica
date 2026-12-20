"use client";

import { useRef, useState, type ReactElement } from "react";
import { useQuery } from "@tanstack/react-query";
import { Loader2 } from "@multica/ui/icons";
import { applicationPlanOptions, useApplicationOperation, type Application, type ApplicationBoard, type ApplicationOperationRequest } from "@multica/core/applications";
import { useAuthStore } from "@multica/core/auth";
import { runtimeDisplayLabel, runtimeListOptions, isRuntimeUsableForUser } from "@multica/core/runtimes";
import { memberListOptions } from "@multica/core/workspace/queries";
import { api } from "@multica/core/api";
import { Button } from "@multica/ui/components/ui/button";
import { Switch } from "@multica/ui/components/ui/switch";
import { Dialog, DialogClose, DialogContent, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@multica/ui/components/ui/dialog";
import { RuntimePicker } from "../agents/components/runtime-picker";
import { useT } from "../i18n";
import { useLocale } from "../i18n";
import { applicationRequestKey, type ApplicationRequestKey } from "@multica/core/applications/request-key";
import { useApplicationActionLabels } from "./application-action-labels";
import { ApplicationStatusBadge } from "./controls";

type Action = ApplicationOperationRequest["action"];


function OperationForm({ workspaceId, application, board, action, initialRuntimeId, onAccepted }: { workspaceId: string; application: Application; board: ApplicationBoard; action: Action; initialRuntimeId?: string; onAccepted: () => void }) {
  const { t } = useT("applications");
  const labels = useApplicationActionLabels();
  const locale = useLocale();
  const [runtimeId, setRuntimeId] = useState(initialRuntimeId ?? "");
  const [placements, setPlacements] = useState<Record<string, string>>({});
  const [force, setForce] = useState(false);
  const [error, setError] = useState("");
  const requestKey = useRef<ApplicationRequestKey | null>(null);
  const userId = useAuthStore((state) => state.user?.id ?? null);
  const runtimes = useQuery(runtimeListOptions(workspaceId));
  const members = useQuery(memberListOptions(workspaceId));
  const local=useQuery({queryKey:["local-application-support",workspaceId,application.id,runtimeId,application.revision],queryFn:()=>api.supportsLocalApplication(workspaceId,application.id,runtimeId,application.revision),enabled:!!runtimeId&&["start","stop","restart"].includes(action),networkMode:"always",retry:false});
  const plan = useQuery({ ...applicationPlanOptions(workspaceId, application.id, application.revision), enabled: !local.isError && local.data!==true&&action !== "stop" && action !== "unpublish" });
  const operation = useApplicationOperation(workspaceId, application.id);
  const capable = (runtimes.data ?? []).filter((runtime) => Array.isArray(runtime.metadata.capabilities) && runtime.metadata.capabilities.includes("applications-v1"));
  const selected = capable.find((runtime) => runtime.id === runtimeId);
  const usable = local.data===true || !!selected && isRuntimeUsableForUser(selected, userId);
  const byId = new Map(board.applications.map((app) => [app.id, app]));
  const placementIds = [...new Set((plan.data?.nodes ?? []).flatMap((node) => [node.id, ...node.dependencies.map((dependency) => dependency.id)]))];

  const submit = async () => {
    if (!usable) return;
    const input = { action, revision: application.revision, runtime_id: runtimeId, placements, force };
    try {
      setError("");
      requestKey.current = applicationRequestKey(requestKey.current, { workspaceId, applicationId: application.id, request: input });
      await operation.mutateAsync({ ...input, idempotency_key: requestKey.current.key });
      onAccepted();
    } catch (cause) { setError(cause instanceof Error ? cause.message : t(($) => $.invalid_config)); }
  };

  return <>
    <div className="min-h-0 space-y-4 overflow-y-auto py-1">
      <RuntimePicker runtimes={capable} runtimesLoading={runtimes.isPending} members={members.data ?? []} currentUserId={userId} selectedRuntimeId={runtimeId} onSelect={setRuntimeId} disabled={operation.isPending} />
      {selected && <div className="flex flex-wrap items-center gap-3 rounded-lg bg-muted/40 p-3 text-caption"><span className="font-medium">{runtimeDisplayLabel(selected)}</span><ApplicationStatusBadge status={selected.status} />{selected.last_seen_at && <span className="text-muted-foreground">{t(($) => $.runtime_last_seen)} {new Date(selected.last_seen_at).toLocaleString(locale)}</span>}{Array.isArray(selected.metadata.capabilities) && <span className="text-muted-foreground">{t(($) => $.runtime_capabilities)} {selected.metadata.capabilities.filter((cap): cap is string => typeof cap === "string").join(", ")}</span>}</div>}
      {!runtimes.isPending && !capable.length && <p role="alert" className="text-caption text-warning">{t(($) => $.runtime_upgrade)}</p>}
      {application.kind === "composition" && placementIds.length > 0 && <details className="rounded-lg border p-3"><summary className="cursor-pointer text-body font-medium">{t(($) => $.placement)}</summary><div className="mt-4 space-y-4">{placementIds.map((id) => <div key={id} className="space-y-2"><p className="break-words text-caption font-medium">{byId.get(id)?.name ?? id}</p><RuntimePicker runtimes={capable} members={members.data ?? []} currentUserId={userId} selectedRuntimeId={placements[id] ?? runtimeId} onSelect={(value) => setPlacements((current) => ({ ...current, [id]: value }))} disabled={operation.isPending} /></div>)}</div></details>}
      {(action === "stop" || action === "restart") && <div className="space-y-3 rounded-lg border p-3"><p className="text-caption text-muted-foreground">{t(($) => $.force_help)}</p><label className="flex items-center justify-between gap-4 text-caption">{t(($) => $.force)}<Switch checked={force} onCheckedChange={setForce} disabled={operation.isPending} /></label></div>}
      {local.isError && <p role="alert" className="break-words text-caption text-destructive">{local.error instanceof Error ? local.error.message : t(($) => $.invalid_config)}</p>}
      {local.data!==true&&!local.isError&&plan.isError && action !== "stop" && action !== "unpublish" && <p role="alert" className="break-words text-caption text-destructive">{plan.error.message}</p>}
      {error && <p role="alert" className="break-words text-caption text-destructive">{error}</p>}
    </div>
    <DialogFooter><DialogClose render={<Button variant="outline" disabled={operation.isPending} />}>{t(($) => $.cancel)}</DialogClose><Button disabled={!usable || local.isError || operation.isPending || !local.isError&&local.data!==true&&plan.isError && action !== "stop" && action !== "unpublish"} aria-busy={operation.isPending} onClick={() => void submit()}>{operation.isPending && <Loader2 className="animate-spin motion-reduce:animate-none" />}{labels[action]}</Button></DialogFooter>
  </>;
}

export function ApplicationOperationDialog({ workspaceId, application, board, action, initialRuntimeId, trigger }: { workspaceId: string; application: Application; board: ApplicationBoard; action: Action; initialRuntimeId?: string; trigger: ReactElement }) {
  const labels = useApplicationActionLabels();
  const [open, setOpen] = useState(false);
  return <Dialog open={open} onOpenChange={setOpen}><DialogTrigger render={trigger} /><DialogContent className="flex max-h-[90%] flex-col sm:max-w-lg" aria-describedby={undefined}><DialogHeader><DialogTitle>{labels[action]} · {application.name}</DialogTitle></DialogHeader>{open && <OperationForm workspaceId={workspaceId} application={application} board={board} action={action} initialRuntimeId={initialRuntimeId} onAccepted={() => setOpen(false)} />}</DialogContent></Dialog>;
}
