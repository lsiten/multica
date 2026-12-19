"use client";

import { Checkbox } from "@multica/ui/components/ui/checkbox";
import { useState } from "react";
import { useWorkspacePaths } from "@multica/core/paths";
import { issueRouteRef } from "@multica/core/paths/paths";
import { useActorName } from "@multica/core/workspace/hooks";
import type { HumanRequest } from "@multica/core/types";
import { Button } from "@multica/ui/components/ui/button";
import { Textarea } from "@multica/ui/components/ui/textarea";
import { Input } from "@multica/ui/components/ui/input";
import { AppLink } from "../navigation";
import { useT } from "../i18n";

export function RequirementBreakdownReview({ request, disabled, onSubmit }: {
  readonly request: HumanRequest;
  readonly disabled: boolean;
  readonly onSubmit: (answer: string) => void;
}) {
  const { t } = useT("issues");
  const paths = useWorkspacePaths();
  const { getActorName } = useActorName();
  const plan = request.payload.requirement_plan ?? [];
  const [draft, setDraft] = useState(() => Object.fromEntries(plan
    .filter(item => !item.existing_issue_id)
    .map(item => [item.key, { include: true, title: item.title, deliverable: item.deliverable, acceptance: item.acceptance, start: false }])));
  const included = plan.filter(item => draft[item.key]?.include);
  const titles = new Map(plan.map(item => [item.key, draft[item.key]?.title ?? item.title]));
  const missing = included.some(item => item.depends_on.some(key =>
    !draft[key]?.include && !plan.find(candidate => candidate.key === key)?.existing_issue_id));
  const answer = JSON.stringify(included.map(item => ({
    key: item.key,
    title: draft[item.key]?.title === item.title ? undefined : draft[item.key]?.title,
    start: draft[item.key]?.start,
    deliverable: draft[item.key]?.deliverable === item.deliverable ? undefined : draft[item.key]?.deliverable,
    acceptance: draft[item.key]?.acceptance === item.acceptance ? undefined : draft[item.key]?.acceptance,
  })));
  const tooLarge = new TextEncoder().encode(answer).length > 8_000;

  return <div className="space-y-2">
    <ul className="space-y-2">
      {plan.map(item => {
        const edit = draft[item.key];
        const owner = item.owner === "agent" ? getActorName("agent", request.agent_id)
          : item.owner === "member" ? getActorName("member", request.recipient_id)
            : t(($) => $.requirement.plan_unassigned);
        return <li key={item.key} className="space-y-2 rounded-md border p-2.5 text-caption">
          {item.existing_issue_id ? <AppLink
            className="font-medium underline underline-offset-2"
            href={paths.issueDetail(issueRouteRef({ id: item.existing_issue_id, identifier: undefined }))}>
            {t(($) => $.requirement.plan_existing, { title: item.title })}
          </AppLink> : edit && <div className="flex items-center gap-2">
            <Checkbox aria-label={t(($) => $.requirement.plan_include, { title: item.title })} checked={edit.include}
              disabled={disabled} onCheckedChange={(checked) => setDraft({ ...draft, [item.key]: { ...edit, include: checked } })} />
            <Input aria-label={t(($) => $.requirement.plan_title, { title: item.title })} maxLength={180} value={edit.title}
              disabled={disabled || !edit.include}
              onChange={(event) => setDraft({ ...draft, [item.key]: { ...edit, title: event.target.value } })} />
          </div>}
          <p className="text-muted-foreground">{owner}</p>
          <p className="break-words">{edit?.deliverable ?? item.deliverable}</p>
          <p className="break-words">{t(($) => $.requirement.plan_acceptance, { text: edit?.acceptance ?? item.acceptance })}</p>
          {edit?.include && <details>
            <summary className="cursor-pointer">{t(($) => $.requirement.plan_edit_content)}</summary>
            <div className="mt-2 space-y-2">
              <label className="block space-y-1">
                <span>{t(($) => $.requirement.plan_deliverable_label)}</span>
                <Textarea maxLength={800} value={edit.deliverable} disabled={disabled}
                  onChange={(event) => setDraft({ ...draft, [item.key]: { ...edit, deliverable: event.target.value } })} />
              </label>
              <label className="block space-y-1">
                <span>{t(($) => $.requirement.plan_acceptance_label)}</span>
                <Textarea maxLength={800} value={edit.acceptance} disabled={disabled}
                  onChange={(event) => setDraft({ ...draft, [item.key]: { ...edit, acceptance: event.target.value } })} />
              </label>
            </div>
          </details>}
          {item.depends_on.length > 0 && <p className="break-words text-muted-foreground">
            {t(($) => $.requirement.plan_depends, { tasks: item.depends_on.map(key => titles.get(key) ?? key).join(" · ") })}
          </p>}
          {item.owner === "agent" && edit?.include && <label className="flex items-center gap-2">
            <Checkbox checked={edit.start} disabled={disabled}
              onCheckedChange={(checked) => setDraft({ ...draft, [item.key]: { ...edit, start: checked } })} />
            {t(($) => $.requirement.plan_start)}
          </label>}
        </li>;
      })}
    </ul>
    {missing && <p role="status" className="text-caption text-destructive">{t(($) => $.requirement.plan_missing)}</p>}
    {tooLarge && <p role="alert" className="text-caption text-destructive">{t(($) => $.requirement.plan_too_large)}</p>}
    <Button disabled={disabled || missing || !included.length || tooLarge || included.some(item => {
      const edit = draft[item.key];
      return !edit?.title.trim() || !edit.deliverable.trim() || !edit.acceptance.trim();
    })}
      onClick={() => onSubmit(answer)}>{request.payload.action_label}</Button>
  </div>;
}

export function RequirementBreakdownReceipt({ ids }: { readonly ids: string[] }) {
  const paths = useWorkspacePaths();
  const { t } = useT("issues");
  return <ul className="space-y-1 text-caption">{ids.map((id, index) => (
    <li key={id}><AppLink
      className="underline underline-offset-2"
      href={paths.issueDetail(issueRouteRef({ id, identifier: undefined }))}>
      {t(($) => $.requirement.plan_created, { number: index + 1 })}
    </AppLink></li>
  ))}</ul>;
}
