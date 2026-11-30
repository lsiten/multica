"use client";

import { useQuery } from "@tanstack/react-query";
import { errorCode } from "@multica/core/api";
import type { IssueWorkflowHandoff } from "@multica/core/api/project-delivery";
import { useWorkspacePaths } from "@multica/core/paths";
import { issueRouteRef } from "@multica/core/paths/paths";
import { useWorkspaceId } from "@multica/core/hooks";
import { issueWorkflowHandoffOptions, useAcceptIssueWorkflowHandoff } from "@multica/core/projects/delivery";
import { useActorName } from "@multica/core/workspace/hooks";
import { Button } from "@multica/ui/components/ui/button";
import { AppLink } from "../navigation";
import { useT } from "../i18n";

export function WorkflowHandoffReceipt({ issueId }: { readonly issueId: string }) {
  const workspaceId = useWorkspaceId();
  const { t } = useT("projects");
  const query = useQuery(issueWorkflowHandoffOptions(workspaceId, issueId));
  if (query.isError && !query.data) return <Button className="mt-2" size="sm" variant="outline" onClick={() => void query.refetch()}>{t(($) => $.delivery.retry)}</Button>;
  return query.data && <div className="mt-2"><HandoffSummary handoff={query.data} /></div>;
}

export function HandoffSummary({ handoff, showIssue = false }: { readonly handoff: IssueWorkflowHandoff; readonly showIssue?: boolean }) {
  const { t } = useT("projects");
  const paths = useWorkspacePaths();
  const wsId = useWorkspaceId();
  const accept = useAcceptIssueWorkflowHandoff(wsId, handoff.issue_id);
  const { getActorName } = useActorName();
  const href = paths.issueDetail(issueRouteRef({ id: handoff.issue_id, identifier: handoff.identifier }));
  const state = handoff.state === "accepted" ? t(($) => $.delivery.handoff_accepted)
    : handoff.state === "unavailable" ? t(($) => $.delivery.handoff_unavailable)
      : handoff.state === "sent" ? t(($) => $.delivery.handoff_sent) : t(($) => $.delivery.unavailable);
  return <div className="space-y-1 rounded-md border p-2.5 text-caption">
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
      {showIssue && <AppLink href={href} className="font-medium underline underline-offset-2">{handoff.identifier} {handoff.title}</AppLink>}
      <span className="font-medium">{state}</span>
      {handoff.assignee_id && <span className="text-muted-foreground">{getActorName(handoff.assignee_type, handoff.assignee_id)}</span>}
      {handoff.can_accept && <Button size="xs" variant="outline" disabled={accept.isPending} aria-busy={accept.isPending}
        onClick={() => accept.mutate(handoff.id)}>{t(($) => $.delivery.handoff_accept)}</Button>}
    </div>
    <div className="flex flex-wrap gap-x-3 text-muted-foreground">
      {handoff.previous_run_id && <AppLink className="underline underline-offset-2" href={`${href}#comment-${handoff.previous_run_id}`}>
        {t(($) => $.delivery.previous_run)}
      </AppLink>}
      {handoff.attachment_count > 0 && <span>{t(($) => $.delivery.attachments, { count: handoff.attachment_count })}</span>}
      {handoff.current_run_id && handoff.current_run_id !== handoff.previous_run_id && <AppLink className="underline underline-offset-2" href={`${href}#comment-${handoff.current_run_id}`}>
        {t(($) => $.delivery.current_run)}
      </AppLink>}
    </div>
    {accept.isError && <p role="alert" className="text-destructive">{errorCode(accept.error) === "workflow_handoff_changed" ? t(($) => $.delivery.handoff_changed) : t(($) => $.delivery.save_failed)}</p>}
  </div>;
}
