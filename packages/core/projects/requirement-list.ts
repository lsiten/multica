import type { ProjectDelivery } from "../api/project-delivery";

type Requirement = ProjectDelivery["requirements"][number];
type Batch = ProjectDelivery["batches"][number]["current"];

export const requirementFilters = [
  "all", "mine", "review", "breakdown", "delivery", "acceptance", "accepted", "required", "unplanned",
] as const;
export type RequirementFilter = (typeof requirementFilters)[number];

export interface RequirementRow {
  requirement: Requirement;
  batch?: Batch;
  required: boolean;
  blocked: boolean;
  mine: boolean;
}

// A requirement can be present in historical batches. Only its live scope
// determines priority, pending work and whether it still needs scheduling.
export function projectRequirementRows(view: ProjectDelivery, userId: string | null): RequirementRow[] {
  const scope = new Map<string, { batch: Batch; required: boolean }>();
  const blocked = new Set<string>();
  for (const { current: batch, risks } of view.batches) {
    if (batch.state !== "open") continue;
    for (const item of batch.scope) {
      const prior = scope.get(item.issue_id);
      if (!prior || (item.required && !prior.required) ||
        (item.required === prior.required && batch.due_date < prior.batch.due_date)) {
        scope.set(item.issue_id, { batch, required: item.required });
      }
    }
    for (const risk of risks) {
      if (risk.kind !== "dependency" && risk.kind !== "external_dependency") continue;
      for (const id of risk.requirement_ids) blocked.add(id);
    }
  }
  const rows = view.requirements.map(requirement => {
    const membership = scope.get(requirement.id);
    return {
      requirement,
      batch: membership?.batch,
      required: membership?.required ?? false,
      blocked: blocked.has(requirement.id),
      mine: !!userId && ((!!requirement.review_id && requirement.reviewer_id === userId) ||
        (requirement.assignee_type === "member" && requirement.assignee_id === userId)),
    };
  });
  // Keep the server order for ties. Reviews assigned to me precede other work.
  const priority = (row: RequirementRow) => {
    if (row.requirement.review_id && row.requirement.reviewer_id === userId) return 0;
    if (row.requirement.phase === "accepted" || row.requirement.phase === "cancelled") return 3;
    return row.required ? 1 : 2;
  };
  return rows.sort((a, b) => priority(a) - priority(b));
}

export function matchesRequirement(row: RequirementRow, filter: RequirementFilter) {
  const item = row.requirement;
  switch (filter) {
    case "all": return true;
    case "mine": return row.mine;
    case "review": return item.phase === "review" || item.phase === "change_review" || item.has_draft;
    case "required": return row.required;
    case "unplanned": return !row.batch && item.phase !== "accepted" && item.phase !== "cancelled";
    default: return item.phase === filter;
  }
}
