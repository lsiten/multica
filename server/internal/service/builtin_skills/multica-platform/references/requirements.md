# Requirements

A **requirement** is an issue with `kind=requirement`. It is always top-level.
Its description is the draft document. After confirmation, the approved
checkpoint stays available while the draft is edited. Delivery work belongs in
ordinary `task` sub-issues under the requirement issue.

```bash
multica issue create --title "Spec for X" --kind requirement --description-file ./req.md
# 404 for a kind=task issue.
multica issue requirement <issue-id> --output json
multica issue requirement <issue-id> --confirmed-document
```

`lifecycle_status` is `pending_confirm` before initial approval and `confirmed`
afterwards. `confirmed_revision`, `confirmed_by`, and `confirmed_at` identify
the approved checkpoint. `unconfirmed_change` means newer draft text exists.
`active_review` identifies the current card and recipient. `accepted_revision`
records accepted delivery separately from document confirmation.

## Confirm and change — the agent drives it, the human only answers

Use `multica human-request create --body-file request.json` from the requirement
run. Use card controls for the decision. Keep the action label concrete and put
verification details and linked evidence in the card. The server records the
document checkpoint when it creates the card and verifies it before applying an
answer. If the document or task scope changed, submit a revised card.

| Request key | When | Payload |
| --- | --- | --- |
| `requirement-confirm` | Initial draft is ready | `kind: confirmation`. Explain what the reviewer is agreeing to and what happens after confirmation. |
| `requirement-change-review` | Draft differs from the approved checkpoint | Specify an explicit `affected_scope`: `none`, `selected`, or `all`. For `none` use `kind: confirmation`. For `selected` or `all` use `kind: choice` and offer the applicable choices from `keep`, `redo`, `cancel`, `adjust`. |
| `requirement-breakdown` | Approved requirement is ready to split into delivery work | `kind: input`, `input_label`, and `requirement_plan`. The member selects tasks in the card and the service creates them in one transaction. |
| `requirement-acceptance` | Direct delivery tasks are done or closed and at least one is done | `kind: confirmation`. Check the approved requirements and acceptance criteria, summarize the result, and provide links to deliverables. Keep the requirement issue open until the decision is recorded. |

For `selected`, provide `affected_issue_ids` with unique direct sub-issue UUIDs.
For `all` or `none`, omit the list. The reviewed target set is part of the
card. Explain the consequences before requesting a decision. `redo` reopens
the selected tasks and stops their active runs. `cancel` cancels the tasks and
stops their active runs. `adjust` flags the tasks for another review.
`keep` leaves them in their current state.

## Delivery

For a breakdown, send 1–12 plan items in dependency order. Each item has a unique
`key`, `title`, `deliverable`, `acceptance`, and `owner`: `agent` (this run's
agent), `member` (the designated recipient), or `unassigned`. Optional
`depends_on` lists earlier item keys whose delivery is required. The platform
links existing direct tasks with the same title. The member can edit titles,
select tasks, and choose which agent tasks may start. Read the card receipt
before continuing so you do not recreate the approved issues.

For acceptance, provide `acceptance_checks`. Each entry includes a `label`,
Markdown `evidence` with the links that support it, and `issue_ids` containing
the relevant direct delivery task UUIDs. Later delivery changes invalidate the
current acceptance. A new card flags only checks with changed evidence for
recheck.

Wait for the initial approval before creating sub-issues. The API enforces this
rule for every descendant. Use `--confirmed-document` as the delivery baseline
while later drafts are being reviewed. When a review authorizes a change, the
platform applies its task decisions and confirms the reviewed checkpoint in one
transaction. Read the resulting issue and card state before continuing.

## Read-only Jev progress pilot

Use this workflow when the requester explicitly asks for a Jev progress
recommendation on a requirement. For example, "Pilot Jev progress advice for
MUL-123. Read-only." Return one recommendation in the current run's result.
The pilot does not create cards, start or assign tasks, post comments, change
status, or write an issue next step. Those actions use the ordinary workflow
when separately requested.

Read the target requirement and its direct delivery tasks:

```bash
multica issue get <requirement-id> --output json
multica issue requirement <requirement-id> --output json
multica issue children <requirement-id> --output json
multica issue runs <requirement-id> --siblings --output json
```

Once confirmed, read the delivery baseline with
`multica issue requirement <requirement-id> --confirmed-document`.
Check candidate blockers, running work and current delivery evidence as needed.
The runs listing is capped. Before claiming a specific task is free, check
its own active runs if the family listing is incomplete.

Decide from recorded facts before calling Jev:

- Reuse a matching active card or run for the same step. Report its real ID
  and the event that would allow work to continue. Independent work may
  remain eligible.
- Follow the platform's review and delivery state. Before approval, propose
  draft clarification or confirmation. After approval, reuse existing child
  tasks and propose a breakdown card if work still needs splitting. An
  unconfirmed change uses the change review flow. A current acceptance
  receipt for the approved revision means acceptance is already recorded.
- Compare each concrete expected result with its observation on the current
  approved revision and delivery head. A current failure means fix and
  retest. A missing result means run the missing check. A stale result means
  obtain evidence for the current revision or head. Wait for an unfinished
  delivery task before recommending requirement acceptance. If all direct
  delivery tasks were cancelled, recommend a scope review.
- Choose a single eligible next action directly. When several actions are
  eligible and depend on semantic judgment, send one managed
  `multica_jev_systemone` request. Use Choice among the actual candidates
  and a companion Noul about whether any candidate fits. Use one Noul per
  semantic acceptance condition. When checking a draft, ask separately
  about the intended actor, observable outcome, and how to verify it.
  Group independent questions and reference the exact evidence fields.
  Keep record identity, approved revision, head, and observations explicit.
  Uncertain answers should name a concrete check or evidence gap. If the
  tool is unavailable, report the remaining semantic judgment for review
  and keep the facts-based recommendation.

Use the ordinary SystemOne tool for the pilot. The managed completion tool
can update the current run's verification gate. If the run itself requires
completion verification, handle that separately under its runtime brief.

Before returning, reread the facts that could invalidate the recommendation,
including the issue revision, approved checkpoint, active card or run,
relevant delivery tasks and evidence head. If they changed, discard the old
recommendation. Give the next action, target, responsible actor if known,
evidence and missing check, and the event that should trigger another look.
Only recommend an acceptance card when the platform prerequisites hold and
each proposed `acceptance_checks` entry can cite concrete current evidence.
