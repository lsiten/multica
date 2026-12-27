import type { HumanRequest, Requirement } from "../types";

/** A new server verifies the complete delivery tree. The direct-child
 * fallback is only for installations that do not report that result yet. */
export function requirementNextStep(
  requirement: Requirement,
  childCount: number | null,
  directChildrenReady: boolean,
) {
  if (requirement.active_review) return null;
  const baseline = requirement.confirmed_revision;
  if (!baseline) return requirement.lifecycle_status === "pending_confirm" ? "confirmation" : null;
  if (requirement.unconfirmed_change) return "change";
  const ready = requirement.delivery_ready ?? directChildrenReady;
  if (requirement.accepted_revision === baseline && (ready || (requirement.delivery_ready == null && childCount == null))) {
    return "accepted";
  }
  if (ready) return "acceptance";
  if (childCount == null) return null;
  return childCount === 0 ? "breakdown" : "additional";
}

export function isRequirementReviewCard(request: HumanRequest) {
  return [
    "requirement-confirm",
    "requirement-change-review",
    "requirement-acceptance",
    "requirement-breakdown",
  ].includes(request.payload.key);
}

type RequirementPlan = NonNullable<HumanRequest["payload"]["requirement_plan"]>;
export type PlanDraft = Record<
  string,
  {
    include: boolean;
    title: string;
    deliverable: string;
    acceptance: string;
    start: boolean;
  }
>;

export function initialPlanDraft(plan: RequirementPlan): PlanDraft {
  return Object.fromEntries(
    plan
      .filter((item) => !item.existing_issue_id)
      .map((item) => [
        item.key,
        {
          include: true,
          title: item.title,
          deliverable: item.deliverable,
          acceptance: item.acceptance,
          start: false,
        },
      ]),
  );
}

export function reviewPlan(plan: RequirementPlan, draft: PlanDraft) {
  const included = plan.filter((item) => !item.existing_issue_id && draft[item.key]?.include);
  const titles = new Map(plan.map((item) => [item.key, draft[item.key]?.title ?? item.title]));
  const existing = new Set(plan.filter((item) => item.existing_issue_id).map((item) => item.key));
  const selected = new Set(included.map((item) => item.key));
  const missing =
    titles.size !== plan.length ||
    included.some((item) => item.depends_on.some((key) => !existing.has(key) && !selected.has(key)));
  const answer = JSON.stringify(
    included.map((item) => {
      const edit = draft[item.key]!;
      return {
        key: item.key,
        title: edit.title === item.title ? undefined : edit.title,
        start: item.owner === "agent" && edit.start,
        deliverable: edit.deliverable === item.deliverable ? undefined : edit.deliverable,
        acceptance: edit.acceptance === item.acceptance ? undefined : edit.acceptance,
      };
    }),
  );
  const tooLarge = new TextEncoder().encode(answer).length > 8_000;
  const valid =
    !missing &&
    !tooLarge &&
    included.length > 0 &&
    included.every((item) => {
      const edit = draft[item.key]!;
      return edit.title.trim() && edit.deliverable.trim() && edit.acceptance.trim();
    });
  return { titles, missing, answer, tooLarge, valid };
}
