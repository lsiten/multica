"use client";

import { useCallback, useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { documentContentVersionOptions } from "@multica/core/chat/document-content-version-queries";
import { useWorkspaceId } from "@multica/core/hooks";
import { requirementOptions } from "@multica/core/issues/queries";
import { useWSEvent, useWSReconnect } from "@multica/core/realtime";
import type { Issue } from "@multica/core/types";
import { useActorName } from "@multica/core/workspace";
import { Button } from "@multica/ui/components/ui/button";
import { escapeMarkdownLabel } from "../../editor/utils/escape-markdown-label";
import { HumanRequestCard } from "../../common/human-request-card";
import { useT } from "../../i18n";
import { RequirementBadge } from "./requirement-badge";

export function RequirementOverview({ issue, childCount, readyForAcceptance, onRequestReview }: {
  readonly issue: Issue;
  readonly childCount: number | null;
  readonly readyForAcceptance: boolean;
  readonly onRequestReview?: (content: string) => Promise<string | false>;
}) {
  const { t } = useT("issues");
  const wsId = useWorkspaceId();
  const { getActorName } = useActorName();
  const [openedReview, setOpenedReview] = useState<string>();
  const [posting, setPosting] = useState(false);
  const [showBaseline, setShowBaseline] = useState(false);
  const [postedRequest, setPostedRequest] = useState<{ revision: number | undefined; kind: string }>();
  const query = useQuery({ ...requirementOptions(wsId, issue.id), refetchInterval: 30_000 });
  const { refetch } = query;
  const refresh = useCallback(() => { void refetch(); }, [refetch]);
  useWSReconnect(refresh);
  useWSEvent("human-request:changed", useCallback((event) => {
    if (event && typeof event === "object" && "issue_id" in event && event.issue_id === issue.id) refresh();
  }, [issue.id, refresh]));

  const requirement = query.data;
  const review = requirement?.active_review;
  const accepted = !!requirement?.accepted_revision && requirement.accepted_revision === requirement.confirmed_revision;
  const draft = !!requirement?.unconfirmed_change;
  const baseline = requirement?.confirmed_revision;
  const approvedDocument = useQuery({
    ...documentContentVersionOptions(wsId, { kind: "issue", id: issue.id }, baseline ?? 0),
    enabled: showBaseline && !!baseline,
  });
  const reviewKind = draft ? "change" : !baseline ? "confirm" : readyForAcceptance && !accepted ? "acceptance"
    : childCount !== null && !readyForAcceptance ? "breakdown" : null;
  const agentId = issue.assignee_type === "agent" ? issue.assignee_id : null;
  const token = issue.description_revision ?? issue.revision;
  useEffect(() => { refresh(); }, [issue.description, refresh]);
  useEffect(() => {
    if (!review) return;
    const remaining = Date.parse(review.expires_at) - Date.now();
    const timer = setTimeout(refresh, Math.min(Math.max(0, remaining), 2_147_483_647));
    return () => clearTimeout(timer);
  }, [review, refresh]);

  async function requestReview() {
    if (!agentId || !reviewKind || !onRequestReview) return;
    const agent = escapeMarkdownLabel(getActorName("agent", agentId));
    const instruction = reviewKind === "change" ? t(($) => $.requirement.request_change)
      : reviewKind === "acceptance" ? t(($) => $.requirement.request_acceptance)
        : reviewKind === "breakdown" ? t(($) => $.requirement.request_breakdown)
          : t(($) => $.requirement.request_confirmation);
    setPosting(true);
    try {
      if (await onRequestReview(`[@${agent}](mention://agent/${agentId}) ${instruction}`)) setPostedRequest({ revision: token, kind: reviewKind });
    } finally {
      setPosting(false);
    }
  }

  return (
    <section className="mt-3 space-y-2" aria-label={t(($) => $.requirement.marker)}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-caption text-muted-foreground">
        <RequirementBadge issue={issue} />
        {baseline != null && <Button size="sm" variant="ghost" aria-expanded={showBaseline}
          onClick={() => setShowBaseline(!showBaseline)}>
          {t(($) => $.requirement.baseline_version, { revision: baseline })}
        </Button>}
        {review ? <span>{t(($) => $.requirement.waiting_for, { name: getActorName("member", review.recipient_id), revision: review.revision })}</span>
          : requirement && <span>{draft ? t(($) => $.requirement.change_draft)
            : !baseline ? t(($) => $.requirement.not_submitted)
              : accepted && readyForAcceptance ? t(($) => $.requirement.accepted)
                : reviewKind === "acceptance" ? t(($) => $.requirement.awaiting_acceptance)
                  : childCount === 0 ? t(($) => $.requirement.awaiting_breakdown)
                    : null}</span>}
        {review ? <Button size="sm" variant="outline" aria-expanded={openedReview === review.id}
          onClick={() => setOpenedReview(openedReview === review.id ? undefined : review.id)}>
          {t(($) => $.requirement.open_review)}
        </Button> : requirement && reviewKind && onRequestReview &&
          (agentId ? <Button size="sm" variant="outline" disabled={posting} aria-busy={posting} onClick={() => void requestReview()}>
            {reviewKind === "acceptance" ? t(($) => $.requirement.submit_acceptance)
              : reviewKind === "breakdown" ? t(($) => $.requirement.submit_breakdown)
                : t(($) => $.requirement.submit_review)}
          </Button> : <span>{t(($) => $.requirement.assign_agent)}</span>)}
        {query.isError && <Button size="sm" variant="outline" onClick={refresh}>{t(($) => $.requirement.reload)}</Button>}
      </div>
      {!review && postedRequest?.revision === token && postedRequest?.kind === reviewKind && reviewKind !== "breakdown" && <p role="status" className="text-caption text-muted-foreground">{t(($) => $.requirement.request_posted)}</p>}
      {showBaseline && baseline != null && (approvedDocument.isError
        ? <Button size="sm" variant="outline" onClick={() => void approvedDocument.refetch()}>{t(($) => $.requirement.reload)}</Button>
        : approvedDocument.isPending
          ? <p role="status" className="text-caption text-muted-foreground">{t(($) => $.requirement.loading_review)}</p>
          : <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-md border p-2 font-mono text-caption">{approvedDocument.data?.content}</pre>)}
      {review && openedReview === review.id && <HumanRequestCard requestId={review.id} />}
    </section>
  );
}
