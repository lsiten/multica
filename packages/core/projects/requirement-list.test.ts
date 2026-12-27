// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { DeliveryRevision, ProjectDelivery } from "../api/project-delivery";
import { matchesRequirement, projectRequirementRows, type RequirementFilter } from "./requirement-list";

function requirement(id: string, phase: string, fields: Partial<ProjectDelivery["requirements"][number]> = {}) {
  return { id, identifier: id, title: id, phase, has_draft: false, ...fields };
}

function batch(id: string, state: DeliveryRevision["state"], due_date: string, ...requiredIds: string[]) {
  return {
    id, state, title: id, revision: 1, due_date, recorded_at: "", changed_by: "owner", reason: "",
    scope: requiredIds.map(issue_id => ({ issue_id, required: true })),
  };
}

function example(): ProjectDelivery {
  const old = batch("history", "closed", "2026-10-01", "format", "signed");
  const current = batch("live", "open", "2026-11-11", "export", "signed");
  current.scope.push({ issue_id: "copy", required: false });
  return {
    batches: [
      { current: old, baseline: old, risks: [] },
      { current, baseline: current, risks: [{ kind: "external_dependency", requirement_ids: ["export"] }] },
    ],
    requirements: [
      requirement("format", "breakdown", { assignee_type: "agent", assignee_id: "me" }),
      requirement("signed", "accepted"),
      requirement("export", "delivery", { assignee_type: "member", assignee_id: "me" }),
      requirement("copy", "acceptance", { reviewer_id: "me", review_id: "card" }),
      requirement("archived", "cancelled"),
      requirement("change", "change_review", { has_draft: true }),
    ],
    handoffs: [], queue: [], start_limit: 1, acceptance_waiting: 0, can_manage: false,
  };
}

describe("project requirements", () => {
  it("surfaces my review first, keeps active delivery scope, and distinguishes assignee types", () => {
    const rows = projectRequirementRows(example(), "me");
    const ids = (filter: RequirementFilter) => rows.filter(row => matchesRequirement(row, filter)).map(row => row.requirement.id);
    expect(ids("all")).toEqual(["copy", "export", "format", "change", "signed", "archived"]);
    expect(ids("mine")).toEqual(["copy", "export"]);
    expect(ids("required")).toEqual(["export", "signed"]);
    expect(ids("unplanned")).toEqual(["format", "change"]);
    expect(ids("review")).toEqual(["change"]);
    expect(ids("accepted")).toEqual(["signed"]);
    expect(ids("acceptance")).toEqual(["copy"]);
    expect(rows[1]).toMatchObject({ required: true, blocked: true, batch: { id: "live" } });
  });

  it("does not double count a requirement in multiple batches or invent a review for an unknown viewer", () => {
    const view = example();
    const urgent = batch("earlier", "open", "2026-11-01", "export");
    view.batches.push({ current: urgent, baseline: urgent, risks: [] });
    const rows = projectRequirementRows(view, null);
    expect(rows.filter(row => row.requirement.id === "export")).toMatchObject([{ batch: { id: "earlier" } }]);
    expect(rows.filter(row => row.mine)).toEqual([]);
    expect(view.requirements[0]?.id).toBe("format");
  });
});
