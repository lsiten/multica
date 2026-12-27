"use client";
import { issueRouteRef } from "@multica/core/paths/paths";

import { createContext, use, useState, type ReactNode } from "react";
import { useStore } from "zustand";
import { useIsMutating, useMutation, useQueryClient } from "@tanstack/react-query";
import { api, ApiError } from "@multica/core/api";
import { useWorkspaceId } from "@multica/core/hooks";
import {
  createWorkProgressActionDraftStore,
  EMPTY_WORK_PROGRESS_ACTION_DRAFT,
  issueProgressKeys,
  type WorkProgressActionDraft,
} from "@multica/core/issue-progress";
import { progressActionCurrent, progressActionScope } from "@multica/core/issue-progress/projection";
import { cachedIssueRouteRef } from "@multica/core/issues/canonical-id";
import { issueKeys } from "@multica/core/issues/queries";
import { useUpdateIssue } from "@multica/core/issues/mutations";
import { useWorkspacePaths } from "@multica/core/paths";
import type { ProgressEntry } from "@multica/core/types";
import { createSafeId } from "@multica/core/utils";
import { Button } from "@multica/ui/components/ui/button";
import { Textarea } from "@multica/ui/components/ui/textarea";
import { useT } from "../../i18n";
import { AppLink } from "../../navigation";
import { AssigneePicker } from "./pickers/assignee-picker";

const ActionDraftContext = createContext<ReturnType<typeof createWorkProgressActionDraftStore> | null>(null);

/** Keep in-progress operations above the project's responsive layout switch. */
export function WorkProgressActionDraftScope({ children }: { children: ReactNode }) {
  const [store] = useState(createWorkProgressActionDraftStore);
  return <ActionDraftContext value={store}>{children}</ActionDraftContext>;
}

interface WorkProgressActionProps {
  entry: ProgressEntry;
  getActorName: (type: string, id: string) => string;
}

export function WorkProgressActions(props: WorkProgressActionProps) {
  const scopedDrafts = use(ActionDraftContext);
  const [drafts] = useState(() => scopedDrafts ?? createWorkProgressActionDraftStore());
  const draft = useStore(drafts, state => state[props.entry.issue.id] ?? EMPTY_WORK_PROGRESS_ACTION_DRAFT);
  // Keep an open draft visible after a refresh withdraws all available actions.
  // Rows with no action or draft don't need mutation and directory observers.
  if (!props.entry.actions?.length && !props.entry.next_step && !draft.opened && !draft.receipt) return null;
  return <ActionControls {...props} draft={draft} drafts={drafts} />;
}

function ActionControls({ entry, getActorName, draft, drafts }: WorkProgressActionProps & {
  draft: WorkProgressActionDraft;
  drafts: ReturnType<typeof createWorkProgressActionDraftStore>;
}) {
  const { t } = useT("projects");
  const workspaceId = useWorkspaceId();
  const client = useQueryClient();
  const paths = useWorkspacePaths();
  const issueId = entry.issue.id;
  const { opened, text, fields, receipt, key } = draft;
  const updateDraft = (change: Partial<WorkProgressActionDraft>) =>
    drafts.setState((state) => ({ [issueId]: { ...(state[issueId] ?? EMPTY_WORK_PROGRESS_ACTION_DRAFT), ...change } }));
  const formStale = !!opened && !progressActionCurrent(entry, opened.scope);
  const requiredFields = opened?.kind === "provide_info" ? opened.missing : [];
  const missingInput = requiredFields.length
    ? requiredFields.some(field => !fields[field]?.trim())
    : (opened?.kind === "provide_info" || opened?.kind === "member_work") && !text.trim();
  const mutationKey = ["work-progress-action", workspaceId, issueId];
  const submitting = useIsMutating({ mutationKey, exact: true }) > 0;
  const assign = useUpdateIssue();
  const mutation = useMutation({
    mutationKey,
    mutationFn: (verdict?: "accept" | "changes") => {
      if (!opened || !entry.revision || formStale || missingInput) throw new Error("Invalid progress action");
      if (opened.kind === "member_work") {
        return api.createComment(entry.issue.id, text).then(() => ({ task_id: null, status: "recorded", issue_id: entry.issue.id }));
      }
      const submissionKey = key || createSafeId();
      if (!key) updateDraft({ key: submissionKey });
      const supplied = requiredFields.length
        ? requiredFields.map(field => `${field}: ${fields[field]?.trim() ?? ""}`).join("\n")
        : text;
      return api.performProgressAction(issueId, {
        kind: opened.kind,
        issue_revision: entry.revision,
        run_id: entry.run?.id ?? "",
        key: submissionKey,
        ...(supplied ? { text: supplied } : {}),
        ...(verdict ? { verdict } : {}),
      });
    },
    onSuccess: async result => {
      updateDraft({
        ...EMPTY_WORK_PROGRESS_ACTION_DRAFT,
        receipt: result.task_id ? t($ => $.work_progress.action_queued) : result.status === "recorded" ? t($ => $.work_progress.action_recorded) : t($ => $.work_progress.action_accepted),
      });
      await Promise.all([client.invalidateQueries({ queryKey: issueProgressKeys.all(workspaceId) }), client.invalidateQueries({ queryKey: issueKeys.all(workspaceId) }), client.invalidateQueries({ queryKey: issueKeys.tasks(entry.issue.id) }), client.invalidateQueries({ queryKey: issueKeys.timeline(entry.issue.id) })]);
    },
  });
  const actionLabels: Record<string, string> = {
    continue: t($ => $.work_progress.action_continue), inspect_continue: t($ => $.work_progress.action_inspect_continue), provide_info: t($ => $.work_progress.action_provide_info), review: t($ => $.work_progress.action_review), rerun: t($ => $.work_progress.action_rerun), assign: t($ => $.work_progress.action_assign), resolve_runtime: t($ => $.work_progress.action_runtime), open_blocker: t($ => $.work_progress.action_blocker), member_work: t($ => $.work_progress.action_member_work),
  };
  const assigneeType = entry.assignee_type === "member" || entry.assignee_type === "agent" || entry.assignee_type === "squad" ? entry.assignee_type : null;
  const actions = entry.actions?.filter(action => action.kind !== "respond" && action.kind !== "manual") ?? [];
  const actor = entry.next_step ? { type: entry.next_step.actor_type, id: entry.next_step.actor_id } : actions[0] ? { type: actions[0].actor_type, id: actions[0].actor_id } : null;
  if (!actions.length && !entry.next_step && !opened && !receipt) return null;
  const blockerRoutes = entry.direct_blockers.length || entry.root_blockers.length
    ? new Map([...entry.direct_blockers, ...entry.root_blockers].map(blocker => [blocker.id, issueRouteRef(blocker)]))
    : null;
  const waitingFact = entry.next_step?.summary ?? (entry.run?.status === "completed" ? t($ => $.work_progress.action_handoff_unknown) : entry.run?.status === "failed" ? t($ => $.work_progress.action_failure_hint) : null);
  return <div className="space-y-2" data-progress-actions>
    {actor && <p className="break-words text-caption">{t($ => $.work_progress.action_actor)}: {actor.id ? getActorName(actor.type, actor.id) : t($ => $.work_progress.action_actor_unknown)}</p>}
    {waitingFact && <p className="break-words text-caption">{waitingFact}</p>}
    {entry.next_step?.missing?.length && opened?.kind !== "provide_info" ? <ul className="list-disc space-y-1 pl-5 text-caption">{entry.next_step.missing.map(field => <li key={field}>{field}</li>)}</ul> : null}
    {entry.next_step?.evidence?.length ? <details><summary className="cursor-pointer text-caption">{t($ => $.work_progress.action_evidence)}</summary><ul className="mt-2 space-y-1 text-caption">{entry.next_step.evidence.map(reference => <li key={reference} className="break-words">{reference}</li>)}</ul></details> : null}
    <div className="flex flex-wrap gap-2">{actions.map((action, index) => {
      const label = actionLabels[action.kind] ?? t($ => $.work_progress.action_scope_hint);
      if (action.kind === "open_blocker" && action.target_issue_id) {
        const target = blockerRoutes?.get(action.target_issue_id)
          ?? cachedIssueRouteRef(client, workspaceId, action.target_issue_id);
        return <AppLink key={action.target_issue_id} href={paths.issueDetail(target)} className="rounded-md border px-3 py-1.5 text-caption hover:bg-accent">{label}</AppLink>;
      }
      if (action.kind === "resolve_runtime") return <AppLink key={action.kind} href={action.actor_type === "agent" && action.actor_id ? paths.agentDetail(action.actor_id) : entry.assignee_type === "agent" && entry.assignee_id ? paths.agentDetail(entry.assignee_id) : paths.runtimes()} className="rounded-md border px-3 py-1.5 text-caption hover:bg-accent">{label}</AppLink>;
      if (action.kind === "assign") return <AssigneePicker key={action.kind} assigneeType={assigneeType} assigneeId={entry.assignee_id} onUpdate={updates => assign.mutate({ id: entry.issue.id, expected_revision: entry.revision, ...updates })} trigger={<Button size="sm" variant="outline">{label}</Button>} />;
      return <div key={action.kind} className="space-y-1"><Button size="sm" variant={index === 0 ? "default" : "outline"} disabled={!action.enabled || submitting} onClick={() => { mutation.reset(); updateDraft({
        ...EMPTY_WORK_PROGRESS_ACTION_DRAFT,
        opened: {
          kind: action.kind,
          scope: progressActionScope(entry, action),
          missing: entry.next_step?.missing ?? [],
        },
      }); }}>{label}</Button>{!action.enabled && <p className="text-micro text-muted-foreground">{action.disabled_reason === "other_member" ? t($ => $.work_progress.action_other_member) : action.disabled_reason === "invocation_not_allowed" ? t($ => $.work_progress.action_permission) : t($ => $.work_progress.action_unavailable)}</p>}</div>;
    })}</div>
    {opened && <div className="space-y-2 rounded-md bg-muted/40 p-3">
      {formStale && <p role="alert" className="text-caption text-destructive">{t($ => $.work_progress.action_changed)}</p>}
      {opened.kind === "rerun" && <p className="text-caption">{t($ => $.work_progress.action_fresh_warning)}</p>}
      {entry.run?.summary && <details open={opened.kind === "review"}><summary className="cursor-pointer text-caption">{t($ => $.work_progress.action_delivery)}</summary><p className="mt-2 whitespace-pre-wrap break-words text-caption">{entry.run.summary}</p></details>}
      {requiredFields.length ? requiredFields.map(field => (
        <label key={field} className="block space-y-1 text-caption">
          <span>{field}</span>
          <Textarea
            value={fields[field] ?? ""}
            onChange={event => updateDraft({ fields: { ...fields, [field]: event.target.value }, key: "" })}
            disabled={submitting}
            maxLength={800}
          />
        </label>
      )) : (
        <label className="block space-y-1 text-caption">
          <span>{opened.kind === "provide_info" ? t($ => $.work_progress.action_information) : opened.kind === "review" ? t($ => $.work_progress.action_review_notes) : t($ => $.work_progress.action_optional_notes)}</span>
          <Textarea value={text} onChange={event => updateDraft({ text: event.target.value, key: "" })} disabled={submitting} maxLength={8000} />
        </label>
      )}
      <div className="flex flex-wrap gap-2">
        {opened.kind === "review" ? <>
          <Button size="sm" disabled={submitting || formStale} onClick={() => mutation.mutate("accept")}>
            {t($ => $.work_progress.action_accept)}
          </Button>
          <Button size="sm" variant="outline" disabled={submitting || formStale || !text.trim()} onClick={() => mutation.mutate("changes")}>
            {t($ => $.work_progress.action_changes)}
          </Button>
        </> : (
          <Button size="sm" disabled={submitting || formStale || missingInput} aria-busy={submitting} onClick={() => mutation.mutate(undefined)}>
            {t($ => $.work_progress.action_submit)}
          </Button>
        )}
        <Button size="sm" variant="outline" disabled={submitting} onClick={() => updateDraft(EMPTY_WORK_PROGRESS_ACTION_DRAFT)}>
          {t($ => $.work_progress.action_cancel)}
        </Button>
      </div>
      {mutation.isError && <p role="alert" className="text-caption text-destructive">{mutation.error instanceof ApiError && mutation.error.status === 409 ? t($ => $.work_progress.action_changed) : t($ => $.work_progress.action_failed)}</p>}
    </div>}
    {receipt && <p role="status" className="text-caption">{receipt}</p>}
  </div>;
}
