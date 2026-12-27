"use client";

import { useState } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { api } from "@multica/core/api";
import { deliveryReadiness, type DeliveryRevision, type ProjectDelivery } from "@multica/core/api/project-delivery";
import { isPastDateOnly } from "@multica/core/issues/date";
import { useWorkspaceId } from "@multica/core/hooks";
import { useWorkspacePaths } from "@multica/core/paths";
import { issueRouteRef } from "@multica/core/paths/paths";
import { projectDeliveryHistoryKey, projectDeliveryOptions } from "@multica/core/projects/delivery";
import { useActorName } from "@multica/core/workspace/hooks";
import { Button } from "@multica/ui/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@multica/ui/components/ui/dialog";
import { useLocale, useT } from "../../i18n";
import { AppLink } from "../../navigation";
import { HandoffSummary } from "../../workflows/workflow-handoff-receipt";
import { DeliveryEditDialog, DeliveryMoveDialog } from "./project-delivery-form";

type Batch = ProjectDelivery["batches"][number];
type Requirements = ProjectDelivery["requirements"];
type DialogState = { kind: "create" } | { kind: "edit" | "move" | "complete" | "history"; batch: DeliveryRevision } | null;

export function ProjectDeliveryPanel({ projectId }: { readonly projectId: string }) {
  const { t } = useT("projects");
  const workspaceId = useWorkspaceId();
  const query = useQuery(projectDeliveryOptions(workspaceId, projectId));
  const [selectedId, setSelectedId] = useState("");
  const [dialog, setDialog] = useState<DialogState>(null);

  if (!query.data) return query.isError ? <div className="space-y-2" role="alert">
    <p className="text-caption text-destructive">{t(($) => $.delivery.load_failed)}</p>
    <Button size="sm" variant="outline" onClick={() => void query.refetch()}>{t(($) => $.delivery.retry)}</Button>
  </div> : <p role="status" className="text-caption text-muted-foreground">{t(($) => $.delivery.loading)}</p>;

  const view = query.data;
  const selected = view.batches.find(batch => batch.current.id === selectedId) ?? view.batches[0];
  const other = view.batches.map(batch => batch.current).filter(batch => batch.id !== selected?.current.id && batch.state === "open");

  return <div className="mx-auto w-full max-w-5xl space-y-5">
    <div className="flex flex-wrap items-center justify-between gap-2">
      {view.batches.length > 0 ? <label className="flex min-w-0 flex-wrap items-center gap-2 text-caption">
        <span>{t(($) => $.delivery.title)}</span>
        <select value={selected?.current.id} onChange={event => setSelectedId(event.target.value)} className="h-8 min-w-0 max-w-full rounded-md border bg-background px-2">
          {view.batches.map(batch => <option key={batch.current.id} value={batch.current.id}>
            {batch.current.title} · {batch.current.due_date}
          </option>)}
        </select>
      </label> : <h2 className="font-medium">{t(($) => $.delivery.title)}</h2>}
      {view.can_manage && <Button size="sm" onClick={() => setDialog({ kind: "create" })}>{t(($) => $.delivery.create)}</Button>}
    </div>
    {query.isRefetchError && <div role="alert" className="flex flex-wrap items-center gap-2 text-caption text-destructive">
      {t(($) => $.delivery.load_failed)}
      <Button size="xs" variant="outline" onClick={() => void query.refetch()}>{t(($) => $.delivery.retry)}</Button>
    </div>}
    {selected ? <DeliveryBatchView batch={selected} requirements={view.requirements} canManage={view.can_manage && !query.isRefetchError}
      hasDestination={other.length > 0} onDialog={kind => setDialog({ kind, batch: selected.current })} />
      : <p className="text-caption text-muted-foreground">{t(($) => $.delivery.empty)}</p>}
    <DeliveryQueue view={view} />
    {view.handoffs.length > 0 && <section className="space-y-2">
      <h3 className="text-body font-medium">{t(($) => $.delivery.handoffs)}</h3>
      {view.handoffs.map(handoff => <HandoffSummary key={handoff.id} handoff={handoff} showIssue />)}
    </section>}
    {(dialog?.kind === "create" || dialog?.kind === "edit" || dialog?.kind === "complete") && <DeliveryEditDialog
      projectId={projectId} batch={dialog.kind === "create" ? undefined : dialog.batch}
      complete={dialog.kind === "complete"} requirements={view.requirements}
      onClose={() => setDialog(null)} onSaved={id => { setSelectedId(id); setDialog(null); }} />}
    {dialog?.kind === "move" && <DeliveryMoveDialog projectId={projectId} batch={dialog.batch}
      candidates={other} requirements={view.requirements} onClose={() => setDialog(null)} />}
    {dialog?.kind === "history" && <DeliveryHistoryDialog projectId={projectId} batch={dialog.batch}
      requirements={view.requirements} onClose={() => setDialog(null)} />}
  </div>;
}

export function useDeliveryPhaseLabels(): Record<string, string> {
  const { t } = useT("projects");
  const tIssues = useT("issues").t;
  return {
    review: tIssues(($) => $.requirement.pending_confirm),
    breakdown: tIssues(($) => $.requirement.awaiting_breakdown),
    change_review: tIssues(($) => $.requirement.change_pending),
    acceptance: tIssues(($) => $.requirement.awaiting_acceptance),
    accepted: tIssues(($) => $.requirement.accepted),
    dependency: t(($) => $.delivery.dependency),
    external_dependency: t(($) => $.delivery.external_dependency),
    cancelled: tIssues(($) => $.status.cancelled),
    unavailable: t(($) => $.delivery.unavailable),
    scope_moved: t(($) => $.delivery.scope_moved),
    no_delivery: t(($) => $.delivery.no_delivery),
    delivery: tIssues(($) => $.status.in_progress),
  };
}

function DeliveryBatchView({ batch, requirements, canManage, hasDestination, onDialog }: {
  readonly batch: Batch;
  readonly requirements: Requirements;
  readonly canManage: boolean;
  readonly hasDestination: boolean;
  readonly onDialog: (kind: "edit" | "move" | "complete" | "history") => void;
}) {
  const { t } = useT("projects");
  const tIssues = useT("issues").t;
  const { getActorName } = useActorName();
  const paths = useWorkspacePaths();
  const refs = new Map(requirements.map(item => [item.id, item]));
  const phaseLabels = useDeliveryPhaseLabels();
  const current = batch.current;
  const required = current.scope.filter(item => item.required);
  const { accepted } = deliveryReadiness(current, requirements);
  const overdue = current.state === "open" && accepted < required.length && isPastDateOnly(current.due_date);
  const initialScope = new Map(batch.baseline.scope.map(item => [item.issue_id, item.required]));
  const currentScope = new Map(current.scope.map(item => [item.issue_id, item.required]));
  const added = current.scope.filter(item => !initialScope.has(item.issue_id)).length;
  const removed = batch.baseline.scope.filter(item => !currentScope.has(item.issue_id)).length;
  const changed = current.scope.filter(item => initialScope.has(item.issue_id) && initialScope.get(item.issue_id) !== item.required).length;
  const editable = canManage && current.state === "open";

  return <section className="space-y-3 rounded-lg border p-3 sm:p-4">
    <div className="flex flex-wrap items-start justify-between gap-2">
      <div className="min-w-0 space-y-1">
        <h2 className="break-words text-body font-medium">{current.title}</h2>
        <p className="text-caption text-muted-foreground">
          {t(($) => $.delivery.due)} {current.due_date} · {t(($) => $.delivery.readiness, { accepted, total: required.length })}
          {current.state === "closed" && ` · ${t(($) => $.delivery.closed)}`}
          {overdue && <span className="text-destructive"> · {t(($) => $.delivery.overdue)}</span>}
        </p>
      </div>
      <div className="flex flex-wrap gap-1.5">
        {editable && <Button size="xs" variant="outline" onClick={() => onDialog("edit")}>{t(($) => $.delivery.edit)}</Button>}
        {editable && hasDestination && current.scope.length > 0 && <Button size="xs" variant="outline" onClick={() => onDialog("move")}>{t(($) => $.delivery.move)}</Button>}
        {editable && accepted === required.length && <Button size="xs" variant="outline" onClick={() => onDialog("complete")}>{t(($) => $.delivery.complete)}</Button>}
        <Button size="xs" variant="ghost" onClick={() => onDialog("history")}>{t(($) => $.delivery.history)}</Button>
      </div>
    </div>
    {current.revision > 1 && <div className="space-y-1 text-caption text-muted-foreground">
      <p>{t(($) => $.delivery.baseline_delta, { original: batch.baseline.due_date, added, removed, changed })}</p>
      {current.reason && <p className="break-words">{current.reason}</p>}
    </div>}
    {batch.risks.length > 0 && <div className="space-y-1">
      <h3 className="text-caption font-medium">{t(($) => $.delivery.risks)}</h3>
      <ul className="space-y-1 text-caption">
        {batch.risks.map(risk => <li key={`${risk.kind}:${risk.issue_id ?? risk.requirement_ids[0]}`} className="flex flex-wrap gap-x-2 gap-y-0.5">
          <span className="font-medium text-warning">{phaseLabels[risk.kind] ?? t(($) => $.delivery.unavailable)}</span>
          {risk.issue_id && <AppLink className="break-words underline underline-offset-2"
            href={paths.issueDetail(issueRouteRef({ id: risk.issue_id, identifier: risk.identifier }))}>
            {risk.identifier} {risk.title}
          </AppLink>}
          {risk.issue_id && risk.review_id && risk.reviewer_id && <AppLink className="text-muted-foreground underline underline-offset-2"
            href={`${paths.issueDetail(issueRouteRef({ id: risk.issue_id, identifier: risk.identifier }))}#comment-${risk.review_id}`}>
            {t(($) => $.delivery.review_assignment, { name: getActorName("member", risk.reviewer_id) })}
          </AppLink>}
          {(risk.kind === "dependency" || risk.kind === "external_dependency") &&
            <span className="text-muted-foreground">{t(($) => $.delivery.impacts, { count: risk.requirement_ids.length })}</span>}
        </li>)}
      </ul>
    </div>}
    <ul className="divide-y border-t text-caption">
      {current.scope.map(item => {
        const ref = refs.get(item.issue_id);
        return <li key={item.issue_id} className="flex flex-wrap items-baseline gap-x-2 gap-y-1 py-2">
          {ref ? <AppLink className="min-w-0 break-words underline underline-offset-2"
            href={paths.issueDetail(issueRouteRef({ id: ref.id, identifier: ref.identifier }))}>{ref.identifier} {ref.title}</AppLink>
            : <span>{item.identifier && `${item.identifier} · `}{t(($) => $.delivery.unavailable)}</span>}
          {item.required && <span className="rounded-md bg-muted px-1.5 py-0.5 text-micro">{t(($) => $.delivery.required)}</span>}
          {ref && <span className="text-muted-foreground">{current.state === "closed" && item.required ? phaseLabels.accepted : phaseLabels[ref.phase] ?? t(($) => $.delivery.unavailable)}</span>}
          {ref?.has_draft && <span className="text-muted-foreground">{tIssues(($) => $.requirement.change_draft)}</span>}
        </li>;
      })}
      {!current.scope.length && <li className="py-2 text-muted-foreground">{t(($) => $.delivery.no_requirements)}</li>}
    </ul>
  </section>;
}

function DeliveryQueue({ view }: { readonly view: ProjectDelivery }) {
  const { t } = useT("projects");
  const paths = useWorkspacePaths();
  if (!view.queue.length && !view.acceptance_waiting) return null;
  return <section className="space-y-2">
    <h3 className="text-body font-medium">{t(($) => $.delivery.queue)}</h3>
    {view.acceptance_waiting > 0 && <p className="text-caption text-muted-foreground">{t(($) => $.delivery.acceptance_waiting, { count: view.acceptance_waiting })}</p>}
    {view.queue.length > 0 && <p className="text-caption text-muted-foreground">{t(($) => $.delivery.start_limit, { count: view.start_limit })}</p>}
    <ol className="divide-y rounded-md border px-3 text-caption">
      {view.queue.map(item => <li key={item.id} className="flex flex-wrap items-baseline gap-x-2 gap-y-1 py-2">
        <AppLink className="min-w-0 break-words underline underline-offset-2" href={paths.issueDetail(issueRouteRef(item))}>
          {item.identifier} {item.title}
        </AppLink>
        {item.required_deliveries > 0 && <span>{t(($) => $.delivery.impacts, { count: item.required_deliveries })}</span>}
        {item.due_date && <span className="text-muted-foreground">{item.due_date}</span>}
      </li>)}
    </ol>
  </section>;
}

function DeliveryHistoryDialog({ projectId, batch, requirements, onClose }: {
  readonly projectId: string; readonly batch: DeliveryRevision; readonly requirements: Requirements; readonly onClose: () => void;
}) {
  const { t } = useT("projects");
  const locale = useLocale();
  const { getActorName } = useActorName();
  const workspaceId = useWorkspaceId();
  const query = useInfiniteQuery({
    queryKey: projectDeliveryHistoryKey(workspaceId, projectId, batch.id),
    queryFn: ({ pageParam, signal }) => api.getProjectDeliveryHistory(projectId, batch.id, pageParam, signal),
    initialPageParam: undefined as number | undefined,
    getNextPageParam: page => page.has_more ? page.revisions.at(-1)?.revision : undefined,
  });
  const refs = new Map(requirements.map(item => [item.id, item]));
  const revisions = query.data?.pages.flatMap(page => page.revisions) ?? [];
  return <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
    <DialogContent className="max-h-[90%] overflow-y-auto sm:max-w-xl">
      <DialogHeader><DialogTitle>{t(($) => $.delivery.history)}</DialogTitle></DialogHeader>
      {query.isPending && <p role="status" className="text-caption">{t(($) => $.delivery.loading)}</p>}
      {query.isError && <div role="alert" className="space-x-2 text-caption">
        {t(($) => $.delivery.load_failed)} <Button size="xs" variant="outline" onClick={() => void query.refetch()}>{t(($) => $.delivery.retry)}</Button>
      </div>}
      <ul className="divide-y text-caption">
        {revisions.map(revision => <li key={revision.revision} className="space-y-1 py-2">
          <p className="break-words font-medium">{t(($) => $.delivery.version, { version: revision.revision })} · {revision.title} · {revision.due_date} · {
            revision.state === "closed" ? t(($) => $.delivery.closed) : revision.state === "open" ? t(($) => $.delivery.open) : t(($) => $.delivery.unavailable)
          }</p>
          <p className="text-muted-foreground">{getActorName("member", revision.changed_by)} · {new Date(revision.recorded_at).toLocaleString(locale)}</p>
          {revision.reason && <p className="whitespace-pre-wrap break-words">{revision.reason}</p>}
          {!!revision.scope.length && <p className="break-words text-muted-foreground">
            {revision.scope.map(item => {
              const requirement = refs.get(item.issue_id);
              const identifier = item.identifier || requirement?.identifier || item.issue_id;
              const name = `${identifier} · ${requirement?.title ?? t(($) => $.delivery.unavailable)}`;
              return item.required ? `${name} (${t(($) => $.delivery.required)})` : name;
            }).join(" · ")}
          </p>}
        </li>)}
      </ul>
      {query.hasNextPage && <Button size="sm" variant="outline" disabled={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>
        {t(($) => $.delivery.more)}
      </Button>}
    </DialogContent>
  </Dialog>;
}
