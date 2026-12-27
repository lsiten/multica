"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { documentContentVersionOptions } from "@multica/core/chat/document-content-version-queries";
import { useWorkspaceId } from "@multica/core/hooks";
import { requirementNextStep } from "@multica/core/human-requests/requirements";
import { markRequirementForRefresh, requirementOptions } from "@multica/core/issues/queries";
import { useWSEvent, useWSStatus } from "@multica/core/realtime";
import type { Issue, Requirement } from "@multica/core/types";
import { useActorName } from "@multica/core/workspace";
import { Button } from "@multica/ui/components/ui/button";
import { escapeMarkdownLabel } from "../../editor/utils/escape-markdown-label";
import { HumanRequestCard } from "../../common/human-request-card";
import { useT } from "../../i18n";
import { RequirementBadge } from "./requirement-badge";

type IssuesT = ReturnType<typeof useT<"issues">>["t"];
type ReviewRequest = (content: string) => Promise<string | false>;
type RequirementProps = {
  readonly issue: Issue;
  readonly childCount: number | null;
  readonly readyForAcceptance: boolean;
  readonly onRequestReview?: ReviewRequest;
};

function reviewStatus(t: IssuesT, review: NonNullable<Requirement["active_review"]>, name: string) {
  const params = { name, revision: review.revision };
  switch (review.key) {
    case "requirement-confirm": return t(($) => $.requirement.waiting_confirmation, params);
    case "requirement-change-review": return t(($) => $.requirement.waiting_change, params);
    case "requirement-breakdown": return t(($) => $.requirement.waiting_breakdown, params);
    case "requirement-acceptance": return t(($) => $.requirement.waiting_acceptance, params);
    default: return t(($) => $.requirement.waiting_for, params);
  }
}

function nextStep(t: IssuesT, requirement: Requirement, childCount: number | null, readyForAcceptance: boolean) {
  const step = requirementNextStep(requirement, childCount, readyForAcceptance);
  if (step === null) return null;
  if (step === "confirmation") {
    return {
      status: t(($) => $.requirement.not_submitted),
      label: t(($) => $.requirement.submit_review),
      instruction: t(($) => $.requirement.request_confirmation),
    };
  }
  if (step === "change") {
    return {
      status: t(($) => $.requirement.change_draft),
      label: t(($) => $.requirement.submit_review),
      instruction: t(($) => $.requirement.request_change),
    };
  }

  if (step === "accepted") {
    return { status: t(($) => $.requirement.accepted) };
  }
  if (step === "acceptance") {
    return {
      status: t(($) => $.requirement.awaiting_acceptance),
      label: t(($) => $.requirement.submit_acceptance),
      instruction: t(($) => $.requirement.request_acceptance),
    };
  }
  if (step === "breakdown") {
    return {
      status: t(($) => $.requirement.awaiting_breakdown),
      label: t(($) => $.requirement.submit_breakdown),
      instruction: t(($) => $.requirement.request_breakdown),
    };
  }
  return {
    status: t(($) => $.requirement.delivery_pending),
    label: t(($) => $.requirement.submit_additional),
    instruction: `${t(($) => $.requirement.request_breakdown)} ${t(($) => $.requirement.only_missing)}`,
    supplemental: true,
  };
}

function RequestReviewButton({ issueId, label, content, supplemental, onRequestReview }: {
  issueId: string;
  label: string;
  content: string;
  supplemental?: boolean;
  onRequestReview: ReviewRequest;
}) {
  const { t } = useT("issues");
  const wsId = useWorkspaceId();
  const client = useQueryClient();
  const mutationKey = ["requirement-review", wsId, issueId];
  const posting = useIsMutating({ mutationKey, exact: true }) > 0;
  const request = useMutation({
    mutationKey,
    // The comment mutation owns the offline queue and its idempotency key.
    networkMode: "always",
    mutationFn: (content: string) => onRequestReview(content),
    retry: false,
  });

  function send() {
    // A second click (including in another open view) can precede the next render.
    if (client.isMutating({ mutationKey, exact: true })) return;
    request.mutate(content);
  }

  return (
    <>
      <Button size="sm" variant={supplemental ? "ghost" : "outline"} disabled={posting} aria-busy={posting} onClick={send}>
        {label}
      </Button>
      {request.data && <span role="status">{t(($) => $.requirement.request_posted)}</span>}
      {request.isError && <span role="alert" className="text-destructive">{t(($) => $.comment.send_failed)}</span>}
    </>
  );
}

export function RequirementOverview({ issue, childCount, readyForAcceptance, onRequestReview }: RequirementProps) {
  const { t } = useT("issues");
  const wsId = useWorkspaceId();
  const { getActorName } = useActorName();
  const [openedReview, setOpenedReview] = useState<string>();
  const [openedBaseline, setOpenedBaseline] = useState<string>();
  const client = useQueryClient();
  const wsStatus = useWSStatus();
  const query = useQuery({
    ...requirementOptions(wsId, issue.id),
    // Nested deliveries can change without a direct child or review event.
    // Idle drafts use a slower safety net while realtime is connected.
    refetchInterval: (current) => {
      if (wsStatus === "offline" || current.state.status === "error") return false;
      const hasDelivery = current.state.data?.confirmed_revision && childCount !== 0;
      return wsStatus === "connected" && !hasDelivery ? 120_000 : 30_000;
    },
  });
  const { refetch } = query;
  const refresh = useCallback(() => {
    markRequirementForRefresh(client, wsId, issue.id);
  }, [client, wsId, issue.id]);
  // Reconnect already invalidates the whole workspace's issue queries.
  useWSEvent("human-request:changed", useCallback((event) => {
    if (event && typeof event === "object" && "issue_id" in event && event.issue_id === issue.id) refresh();
  }, [issue.id, refresh]));

  const delivery = childCount == null ? null : childCount === 0 ? "empty" : readyForAcceptance ? "ready" : "pending";
  const previous = useRef({ id: issue.id, description: issue.description, delivery });
  useEffect(() => {
    const last = previous.current;
    const sameIssue = last.id === issue.id;
    if (sameIssue && (last.description !== issue.description ||
      (last.delivery != null && delivery != null && last.delivery !== delivery))) refresh();
    previous.current = {
      id: issue.id,
      description: issue.description,
      delivery: delivery ?? (sameIssue ? last.delivery : null),
    };
  }, [issue.id, issue.description, delivery, refresh]);

  const requirement = query.data;
  const review = requirement?.active_review;
  const expiresAt = review?.expires_at;
  useEffect(() => {
    if (!expiresAt) return;
    const remaining = Date.parse(expiresAt) - Date.now();
    const timer = setTimeout(() => void refetch(), Math.min(Math.max(0, remaining), 2_147_483_647));
    return () => clearTimeout(timer);
  }, [review?.id, expiresAt, refetch]);

  const baseline = requirement?.confirmed_revision;
  const baselineKey = JSON.stringify([wsId, issue.id, baseline]);
  const showBaseline = openedBaseline === baselineKey;
  const approvedDocument = useQuery({
    ...documentContentVersionOptions(wsId, { kind: "issue", id: issue.id }, baseline ?? 0),
    enabled: showBaseline && !!baseline && !!wsId && !!issue.id,
  });
  const step = requirement && !review && !query.isError ? nextStep(t, requirement, childCount, readyForAcceptance) : null;
  const agentId = issue.assignee_type === "agent" ? issue.assignee_id : null;

  return (
    <section className="mt-3 space-y-2" aria-label={t(($) => $.requirement.marker)}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-caption text-muted-foreground">
        <RequirementBadge issue={issue} />
        {!!baseline && <Button size="sm" variant="ghost" aria-expanded={showBaseline}
          onClick={() => setOpenedBaseline(showBaseline ? undefined : baselineKey)}>
          {t(($) => $.requirement.baseline_version, { revision: baseline })}
        </Button>}
        {review && <>
          <span className="break-words">{reviewStatus(t, review, getActorName("member", review.recipient_id))}</span>
          <Button size="sm" variant="outline" aria-expanded={openedReview === review.id}
            onClick={() => setOpenedReview(openedReview === review.id ? undefined : review.id)}>
            {t(($) => $.requirement.open_review)}
          </Button>
        </>}
        {step && <span>{step.status}</span>}
        {step?.instruction && onRequestReview && (agentId
          ? <RequestReviewButton
              key={JSON.stringify([wsId, issue.id, issue.description_revision ?? issue.revision, baseline, agentId, step.instruction])}
              issueId={issue.id}
              label={step.label}
              content={`[@${escapeMarkdownLabel(getActorName("agent", agentId))}](mention://agent/${agentId}) ${step.instruction}`}
              supplemental={step.supplemental}
              onRequestReview={onRequestReview}
            />
          : !step.supplemental && <span>{t(($) => $.requirement.assign_agent)}</span>)}
        {query.isError && <Button size="sm" variant="outline" disabled={query.isFetching} onClick={() => void refetch()}>
          {t(($) => $.requirement.reload)}
        </Button>}
      </div>
      {showBaseline && !!baseline && (approvedDocument.isError
        ? <Button size="sm" variant="outline" onClick={() => void approvedDocument.refetch()}>{t(($) => $.requirement.reload)}</Button>
        : approvedDocument.isPending
          ? <p role="status" className="text-caption text-muted-foreground">{t(($) => $.requirement.loading_review)}</p>
          : <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-md border p-2 font-mono text-caption">{approvedDocument.data?.content}</pre>)}
      {review && openedReview === review.id && <HumanRequestCard requestId={review.id} />}
    </section>
  );
}
