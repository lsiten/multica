"use client";

import { Checkbox } from "@multica/ui/components/ui/checkbox";
import { useState } from "react";
import { errorCode } from "@multica/core/api";
import type { DeliveryItem, DeliveryRevision, ProjectDelivery } from "@multica/core/api/project-delivery";
import { useWorkspaceId } from "@multica/core/hooks";
import { useMoveProjectDelivery, useSaveProjectDelivery } from "@multica/core/projects/delivery";
import { Button } from "@multica/ui/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@multica/ui/components/ui/dialog";
import { Input } from "@multica/ui/components/ui/input";
import { Textarea } from "@multica/ui/components/ui/textarea";
import { useT } from "../../i18n";

type Requirements = ProjectDelivery["requirements"];

export function DeliveryEditDialog({ projectId, batch, complete = false, requirements, onClose, onSaved }: {
  readonly projectId: string;
  readonly batch?: DeliveryRevision;
  readonly complete?: boolean;
  readonly requirements: Requirements;
  readonly onClose: () => void;
  readonly onSaved: (id: string) => void;
}) {
  const { t } = useT("projects");
  const wsId = useWorkspaceId();
  const save = useSaveProjectDelivery(wsId, projectId);
  const [title, setTitle] = useState(batch?.title ?? "");
  const [due, setDue] = useState(batch?.due_date ?? "");
  const [reason, setReason] = useState("");
  const [scope, setScope] = useState<DeliveryItem[]>(batch?.scope ?? []);
  const [filter, setFilter] = useState("");
  const required = scope.filter(item => item.required);
  const accepted = new Set(requirements.filter(item => item.phase === "accepted").map(item => item.id));
  const remaining = required.filter(item => !accepted.has(item.issue_id)).length;
  const invalid = !title.trim() || !due || (!batch && !required.length) || (!!batch && !reason.trim())
    || (complete && remaining > 0);
  const known = new Set(requirements.map(item => item.id));
  const rows = requirements.filter(item => `${item.identifier} ${item.title}`.toLocaleLowerCase().includes(filter.trim().toLocaleLowerCase()));

  function remove(id: string) { setScope(current => current.filter(item => item.issue_id !== id)); }

  return <Dialog open onOpenChange={open => { if (!open && !save.isPending) onClose(); }}>
    <DialogContent className="max-h-[90%] overflow-y-auto sm:max-w-2xl">
      <DialogHeader>
        <DialogTitle>{complete ? t(($) => $.delivery.complete) : batch ? t(($) => $.delivery.edit) : t(($) => $.delivery.create)}</DialogTitle>
        <DialogDescription>{t(($) => $.delivery.readiness, { accepted: required.length - remaining, total: required.length })}</DialogDescription>
      </DialogHeader>
      <form className="space-y-3" onSubmit={event => {
        event.preventDefault();
        if (invalid || save.isPending) return;
        void save.mutateAsync({
          ...(batch ? { id: batch.id } : {}), expected_revision: batch?.revision ?? 0,
          title, due_date: due, reason, scope, state: complete ? "closed" : "open",
        }).then(revision => onSaved(revision.id), () => {});
      }}>
        {!complete && <>
          <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_10rem]">
            <label className="block space-y-1 text-caption">
              <span>{t(($) => $.delivery.name)}</span>
              <Input required maxLength={100} disabled={save.isPending} value={title} onChange={event => setTitle(event.target.value)} />
            </label>
            <label className="block space-y-1 text-caption">
              <span>{t(($) => $.delivery.due)}</span>
              <Input type="date" aria-label={t(($) => $.delivery.due)} required disabled={save.isPending} value={due} onChange={event => setDue(event.target.value)} />
            </label>
          </div>
          <Input value={filter} onChange={event => setFilter(event.target.value)} aria-label={t(($) => $.delivery.search)} placeholder={t(($) => $.delivery.search)} />
          <ul className="max-h-60 space-y-1 overflow-auto rounded-md border p-2">
            {rows.map(item => {
              const selected = scope.find(candidate => candidate.issue_id === item.id);
              return <li key={item.id} className="flex flex-wrap gap-2 p-1 text-caption">
                <label className="flex min-w-0 flex-1 items-center gap-2">
                  <Checkbox checked={!!selected} disabled={save.isPending || (!selected && scope.length >= 100)}
                    onCheckedChange={(checked) => checked
                      ? setScope(current => [...current, { issue_id: item.id, required: true }])
                      : remove(item.id)} />
                  <span className="break-words">{item.identifier} {item.title}</span>
                </label>
                {selected && <label className="flex items-center gap-1">
                  <Checkbox checked={selected.required} disabled={save.isPending}
                    onCheckedChange={(checked) => {
                      const required = checked;
                      setScope(current => current.map(candidate => candidate.issue_id === item.id ? { ...candidate, required } : candidate));
                    }} />
                  {t(($) => $.delivery.required)}
                </label>}
              </li>;
            })}
            {scope.filter(item => !known.has(item.issue_id)).map(item => <li key={item.issue_id} className="flex justify-between gap-2 p-1 text-caption">
              <span>{t(($) => $.delivery.unavailable)}</span>
              <Button type="button" size="xs" variant="ghost" disabled={save.isPending} onClick={() => remove(item.issue_id)}>
                {t(($) => $.delivery.remove)}
              </Button>
            </li>)}
            {!rows.length && <li className="p-1 text-caption text-muted-foreground">{t(($) => $.delivery.no_requirements)}</li>}
          </ul>
        </>}
        {batch && <label className="block space-y-1 text-caption">
          <span>{t(($) => $.delivery.reason)}</span>
          <Textarea required maxLength={500} value={reason} disabled={save.isPending} onChange={event => setReason(event.target.value)} />
        </label>}
        {save.isError && <p role="alert" className="text-caption text-destructive">{errorCode(save.error) === "project_delivery_conflict" ? t(($) => $.delivery.changed) : t(($) => $.delivery.save_failed)}</p>}
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="outline" disabled={save.isPending} onClick={onClose}>{t(($) => $.delivery.cancel)}</Button>
          <Button type="submit" disabled={invalid || save.isPending} aria-busy={save.isPending}>
            {complete ? t(($) => $.delivery.complete) : t(($) => $.delivery.save)}
          </Button>
        </div>
      </form>
    </DialogContent>
  </Dialog>;
}

export function DeliveryMoveDialog({ projectId, batch, candidates, requirements, onClose }: {
  readonly projectId: string;
  readonly batch: DeliveryRevision;
  readonly candidates: DeliveryRevision[];
  readonly requirements: Requirements;
  readonly onClose: () => void;
}) {
  const { t } = useT("projects");
  const wsId = useWorkspaceId();
  const move = useMoveProjectDelivery(wsId, projectId);
  const [target, setTarget] = useState<DeliveryRevision>();
  const [issueId, setIssueId] = useState("");
  const [reason, setReason] = useState("");
  const applies = requirements.filter(item => batch.scope.some(scope => scope.issue_id === item.id));
  const hasDuplicate = target?.scope.some(item => item.issue_id === issueId);
  const remainder = batch.scope.filter(item => item.required && item.issue_id !== issueId);
  const accepted = new Set(requirements.filter(item => item.phase === "accepted").map(item => item.id));
  return <Dialog open onOpenChange={open => { if (!open && !move.isPending) onClose(); }}>
    <DialogContent className="max-h-[90%] overflow-y-auto">
      <DialogHeader>
        <DialogTitle>{t(($) => $.delivery.move)}</DialogTitle>
        <DialogDescription>{t(($) => $.delivery.readiness, { accepted: remainder.filter(item => accepted.has(item.issue_id)).length, total: remainder.length })}</DialogDescription>
      </DialogHeader>
      <form className="space-y-3" onSubmit={event => {
        event.preventDefault();
        if (move.isPending || !issueId || !target || !reason.trim() || hasDuplicate) return;
        void move.mutateAsync({
          from_id: batch.id, to_id: target.id, issue_id: issueId,
          from_revision: batch.revision, to_revision: target.revision, reason,
        }).then(onClose, () => {});
      }}>
        <label className="block space-y-1 text-caption">
          <span>{t(($) => $.delivery.requirement)}</span>
          <select required disabled={move.isPending} className="h-8 w-full rounded-md border bg-background px-2" value={issueId} onChange={event => setIssueId(event.target.value)}>
            <option value="" />
            {applies.map(item => <option key={item.id} value={item.id}>{item.identifier} {item.title}</option>)}
          </select>
        </label>
        <label className="block space-y-1 text-caption">
          <span>{t(($) => $.delivery.destination)}</span>
          <select required disabled={move.isPending} className="h-8 w-full rounded-md border bg-background px-2" value={target?.id ?? ""} onChange={event => setTarget(candidates.find(candidate => candidate.id === event.target.value))}>
            <option value="" />
            {candidates.map(item => <option key={item.id} value={item.id} disabled={item.scope.some(scope => scope.issue_id === issueId)}>
              {item.title} · {item.due_date}
            </option>)}
          </select>
        </label>
        <label className="block space-y-1 text-caption">
          <span>{t(($) => $.delivery.reason)}</span>
          <Textarea required maxLength={500} value={reason} disabled={move.isPending} onChange={event => setReason(event.target.value)} />
        </label>
        {move.isError && <p role="alert" className="text-caption text-destructive">{errorCode(move.error) === "project_delivery_conflict" ? t(($) => $.delivery.changed) : t(($) => $.delivery.save_failed)}</p>}
        <Button type="submit" disabled={!issueId || !target || !reason.trim() || hasDuplicate || move.isPending} aria-busy={move.isPending}>{t(($) => $.delivery.move)}</Button>
      </form>
    </DialogContent>
  </Dialog>;
}
