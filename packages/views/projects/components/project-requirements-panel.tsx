"use client";

import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useAuthStore } from "@multica/core/auth";
import { useWorkspaceId } from "@multica/core/hooks";
import { formatDateOnly, isPastDateOnly } from "@multica/core/issues/date";
import { useModalStore } from "@multica/core/modals";
import { issueRouteRef, useWorkspacePaths } from "@multica/core/paths";
import { projectDeliveryOptions } from "@multica/core/projects/delivery";
import {
  matchesRequirement,
  projectRequirementRows,
  requirementFilters,
  type RequirementFilter,
} from "@multica/core/projects/requirement-list";
import { useActorName } from "@multica/core/workspace/hooks";
import { Button } from "@multica/ui/components/ui/button";
import { Input } from "@multica/ui/components/ui/input";
import { useLocale, useT } from "../../i18n";
import { AppLink } from "../../navigation";
import { useDeliveryPhaseLabels } from "./project-delivery-panel";

const PAGE_SIZE = 50;

export function ProjectRequirementsPanel({ projectId, canCreate, onDelivery, onAttention }: {
  projectId: string;
  canCreate: boolean;
  onDelivery: () => void;
  onAttention: () => void;
}) {
  const { t } = useT("projects");
  const issues = useT("issues").t;
  const locale = useLocale();
  const phases = useDeliveryPhaseLabels();
  const workspaceId = useWorkspaceId();
  const paths = useWorkspacePaths();
  const userId = useAuthStore(state => state.user?.id ?? null);
  const openModal = useModalStore(state => state.open);
  const { getActorName } = useActorName();
  const query = useQuery(projectDeliveryOptions(workspaceId, projectId));
  const [filter, setFilter] = useState<RequirementFilter>("all");
  const [term, setTerm] = useState("");
  const [limit, setLimit] = useState(PAGE_SIZE);
  const rows = useMemo(() => query.data ? projectRequirementRows(query.data, userId) : [], [query.data, userId]);
  const counts = useMemo(() => requirementFilters.map(key => ({
    key, count: rows.filter(row => matchesRequirement(row, key)).length,
  })), [rows]);
  const search = term.trim().toLocaleLowerCase(locale);
  const results = rows.filter(row => matchesRequirement(row, filter) &&
    (!search || [row.requirement.identifier, row.requirement.title, row.batch?.title]
      .some(value => value?.toLocaleLowerCase(locale).includes(search))));
  const labels: Record<RequirementFilter, string> = {
    all: t($ => $.work_progress.filters.all),
    mine: t($ => $.delivery.mine),
    review: t($ => $.work_progress.reasons.requirement_review),
    breakdown: issues($ => $.requirement.awaiting_breakdown),
    delivery: issues($ => $.status.in_progress),
    acceptance: issues($ => $.requirement.awaiting_acceptance),
    accepted: issues($ => $.requirement.accepted),
    required: t($ => $.delivery.required),
    unplanned: t($ => $.delivery.unplanned),
  };
  const title = t($ => $.work_progress.filters.requirements);
  return (
    <section aria-label={title} className="mx-auto w-full max-w-5xl space-y-4">
      <header className="flex flex-wrap items-center gap-2">
        <h2 className="mr-auto text-body font-medium">{title}</h2>
        <Button size="sm" variant="ghost" onClick={onAttention}>{t($ => $.supervision.title)}</Button>
        <Button size="sm" variant="outline" onClick={onDelivery}>{t($ => $.delivery.title)}</Button>
        {canCreate && <Button size="sm" onClick={() => openModal("create-issue", {
          project_id: projectId, initial_kind: "requirement", isolated_draft: true,
        })}>{t($ => $.delivery.create_requirement)}</Button>}
      </header>
      {query.isError && <div role="alert" className="flex items-center gap-2 text-caption">
        <span className="text-destructive">{t($ => $.delivery.load_failed)}</span>
        <Button size="sm" variant="outline" onClick={() => void query.refetch()}>{t($ => $.delivery.retry)}</Button>
      </div>}
      {query.isPending && <p role="status" className="text-caption text-muted-foreground">{t($ => $.delivery.loading)}</p>}
      {query.data && (rows.length === 0
        ? <p className="py-8 text-center text-caption text-muted-foreground">{t($ => $.delivery.no_requirements)}</p>
        : <>
          <Input type="search" aria-label={t($ => $.delivery.search)} placeholder={t($ => $.delivery.search)}
            value={term} onChange={event => { setTerm(event.target.value); setLimit(PAGE_SIZE); }} />
          <div role="group" aria-label={t($ => $.work_progress.filters_label)} className="flex flex-wrap gap-1.5">
            {counts.map(({ key, count }) => (
              <Button key={key} size="xs" variant={key === filter ? "secondary" : "ghost"} aria-pressed={key === filter}
                onClick={() => { setFilter(key); setLimit(PAGE_SIZE); }}>
                {labels[key]} <span className="tabular-nums text-muted-foreground">{count}</span>
              </Button>
            ))}
          </div>
          {!results.length && <p className="py-4 text-caption text-muted-foreground">{t($ => $.delivery.no_matches)}</p>}
          <ul className="divide-y border-t">
            {results.slice(0, limit).map(({ requirement: item, batch, required, blocked }) => {
              const href = paths.issueDetail(issueRouteRef(item));
              const due = item.due_date ?? batch?.due_date;
              const overdue = !!due && !["accepted", "cancelled"].includes(item.phase) && isPastDateOnly(due);
              return (
                <li key={item.id} className="space-y-1.5 py-3 text-caption">
                  <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                    <AppLink href={href} className="min-w-0 flex-1 basis-52 break-words text-body font-medium hover:underline">
                      <span className="mr-2 text-caption font-normal text-muted-foreground">{item.identifier}</span>{item.title}
                    </AppLink>
                    <span>{phases[item.phase] ?? t($ => $.delivery.unavailable)}</span>
                    {blocked && <span className="text-warning">{t($ => $.delivery.dependency)}</span>}
                    {required && <span className="rounded-md bg-muted px-1.5 py-0.5">{t($ => $.delivery.required)}</span>}
                  </div>
                  <div className="flex flex-wrap gap-x-3 gap-y-1 break-words text-muted-foreground">
                    {item.assignee_type !== undefined && <span>{item.assignee_type && item.assignee_id
                      ? getActorName(item.assignee_type, item.assignee_id)
                      : t($ => $.work_progress.no_assignee)}</span>}
                    {item.child_count != null && <span>{issues($ => $.detail.sub_issues_label)} {item.child_count}</span>}
                    {batch && <span className="min-w-0">{batch.title}</span>}
                    {due && <span className={overdue ? "text-destructive" : undefined}>
                      {t($ => $.work_progress.due, { date: formatDateOnly(due, undefined, locale) })}
                    </span>}
                    {item.has_draft && !item.review_id && <span>{issues($ => $.requirement.change_draft)}</span>}
                    {item.review_id && <AppLink href={`${href}#comment-${item.review_id}`}
                      className="text-foreground underline underline-offset-2">
                      {item.reviewer_id && item.reviewer_id !== userId
                        ? t($ => $.delivery.review_assignment, { name: getActorName("member", item.reviewer_id) })
                        : issues($ => $.requirement.open_review)}
                    </AppLink>}
                  </div>
                </li>
              );
            })}
          </ul>
          {results.length > limit && <Button variant="outline" size="sm" onClick={() => setLimit(limit + PAGE_SIZE)}>
            {t($ => $.delivery.more)}
          </Button>}
        </>)}
    </section>
  );
}
