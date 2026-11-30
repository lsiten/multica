"use client";

import { ApiError } from "@multica/core/api";
import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { documentContentVersionOptions } from "@multica/core/chat/document-content-version-queries";
import { useWorkspacePaths } from "@multica/core/paths";
import { issueRouteRef } from "@multica/core/paths/paths";
import type { HumanRequest } from "@multica/core/types";
import { Button } from "@multica/ui/components/ui/button";
import { useT } from "../i18n";
import { ReadonlyContent } from "../editor/readonly-content";
import { AppLink } from "../navigation";
import { useStatusLabel } from "../issues/utils/status-label";
import { renderDiffRows } from "./task-transcript/detail-surfaces";
import { diffTraceLines } from "./task-transcript/trace-event-presenter";

export function isRequirementReviewCard(request: HumanRequest) {
  return ["requirement-confirm", "requirement-change-review", "requirement-acceptance", "requirement-breakdown"].includes(request.payload.key);
}

export function useRequirementReviewDocuments(workspaceId: string, request: HumanRequest) {
  const review = request.payload.requirement_review;
  const ref = { kind: "issue" as const, id: request.issue_id ?? "" };
  const currentRevision = review?.revision ?? 0;
  const baseRevision = review?.base_revision ?? 0;
  const current = useQuery({
    ...documentContentVersionOptions(workspaceId, ref, currentRevision),
    enabled: !!ref.id && currentRevision > 0,
  });
  const base = useQuery({
    ...documentContentVersionOptions(workspaceId, ref, baseRevision),
    enabled: !!ref.id && baseRevision > 0 && currentRevision !== baseRevision,
  });
  const needsBase = baseRevision > 0 && baseRevision !== currentRevision && !(base.error instanceof ApiError && base.error.status === 404);
  return { current, base, needsBase, ready: current.data?.content != null && (!needsBase || base.data?.content != null) };
}

export function RequirementReviewPreview({ request, documents, choice }: {
  readonly request: HumanRequest;
  readonly documents: ReturnType<typeof useRequirementReviewDocuments>;
  readonly choice: string;
}) {
  const { t } = useT("issues");
  const paths = useWorkspacePaths();
  const statusLabel = useStatusLabel(request.workspace_id);
  const review = request.payload.requirement_review;
  const { current, base, needsBase, ready } = documents;
  const reviewedContent = current.data?.content;
  const baseContent = base.data?.content;
  const diff = useMemo(() => needsBase && reviewedContent != null && baseContent != null
    ? diffTraceLines(baseContent.split("\n"), reviewedContent.split("\n"))
    : null, [needsBase, reviewedContent, baseContent]);

  if (!review) return <p role="alert" className="text-caption text-destructive">{t(($) => $.requirement.review_stale)}</p>;

  const impact = choice === "redo" ? t(($) => $.requirement.impact_redo)
    : choice === "cancel" ? t(($) => $.requirement.impact_cancel)
      : choice === "adjust" ? t(($) => $.requirement.impact_adjust)
        : choice === "keep" ? t(($) => $.requirement.impact_keep)
          : null;
  const changeScope = request.payload.affected_scope;
  const targets = new Map(review.targets?.map(target => [target.id, target]));
  return (
    <div className="space-y-2">
      <p className="text-caption text-muted-foreground">{diff && review.base_revision
        ? t(($) => $.requirement.review_compare, { base: review.base_revision, revision: review.revision })
        : t(($) => $.requirement.review_version, { revision: review.revision })}</p>
      {ready ? (
        <div className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-md border p-2 font-mono text-caption">
          {diff ? renderDiffRows(diff, null) : reviewedContent}
        </div>
      ) : current.isError || needsBase && base.isError ? (
        <Button size="sm" variant="outline" onClick={() => {
          void current.refetch();
          if (needsBase) void base.refetch();
        }}>{t(($) => $.requirement.reload)}</Button>
      ) : <p role="status" className="text-caption text-muted-foreground">{t(($) => $.requirement.loading_review)}</p>}
      {changeScope && <p className="text-caption">{changeScope === "none" ? t(($) => $.requirement.scope_none)
        : changeScope === "all" ? t(($) => $.requirement.scope_all)
          : t(($) => $.requirement.scope_selected)}</p>}
      {!!request.payload.acceptance_checks?.length && <ul className="space-y-2">
        {request.payload.acceptance_checks.map(check => (
          <li key={check.label} className="space-y-1 rounded-md border p-2.5 text-caption">
            <div className="flex flex-wrap items-baseline gap-2">
              <span className="font-medium">{check.label}</span>
              {check.needs_recheck && <span className="rounded-md bg-warning/15 px-1.5 py-0.5 text-warning">
                {t(($) => $.requirement.evidence_recheck)}
              </span>}
            </div>
            <ReadonlyContent content={check.evidence} />
            <div className="flex flex-wrap gap-x-3 gap-y-1">
              {check.issue_ids.map(id => {
                const task = targets.get(id);
                return task && <AppLink key={id} className="underline underline-offset-2"
                  href={paths.issueDetail(issueRouteRef({ id, identifier: undefined }))}>
                  {task.title}
                </AppLink>;
              })}
            </div>
          </li>
        ))}
      </ul>}
      {!!review.targets?.length && (
        <ul className="max-h-48 space-y-1 overflow-y-auto text-caption">
          {review.targets.map((target) => (
            <li key={target.id} className="flex flex-wrap items-baseline gap-x-2">
              <AppLink className="min-w-0 break-words font-medium underline underline-offset-2" href={paths.issueDetail(issueRouteRef({ id: target.id, identifier: undefined }))}>
                #{target.number} {target.title}
              </AppLink>
              <span className="shrink-0 text-muted-foreground">{statusLabel(target.status)}</span>
              {target.attachments ? <span className="text-muted-foreground">{t(($) => $.requirement.delivery_files, { count: target.attachments })}</span> : null}
              {target.run_id && <AppLink className="underline underline-offset-2" href={`${paths.issueDetail(issueRouteRef({ id: target.id, identifier: undefined }))}#comment-${target.run_id}`}>
                {t(($) => $.requirement.delivery_run)}
              </AppLink>}
            </li>
          ))}
        </ul>
      )}
      {impact && <p className="text-caption text-muted-foreground">{impact}</p>}
    </div>
  );
}
