// @vitest-environment node
import { describe, expect, it } from "vitest";
import { initialPlanDraft, reviewPlan } from "./requirements";

function item(key: string, depends_on: string[] = []) {
  return {
    key,
    title: key,
    owner: "agent" as const,
    acceptance: "Visible in the report",
    deliverable: "Report",
    depends_on,
  };
}

describe("requirement breakdown confirmation", () => {
  it("includes new tasks without starting agents and never re-creates an existing dependency", () => {
    const plan = [{ ...item("prior"), existing_issue_id: "existing" }, item("next", ["prior"])];
    const draft = initialPlanDraft(plan);
    const result = reviewPlan(plan, draft);
    expect(draft.prior).toBeUndefined();
    expect(result.valid).toBe(true);
    expect(JSON.parse(result.answer)).toEqual([{ key: "next", start: false }]);
  });

  it("sends only changed fields and starts only selected agent-owned tasks", () => {
    const plan = [item("one"), { ...item("two"), owner: "member" as const }];
    const draft = initialPlanDraft(plan);
    draft.one!.title = "Updated";
    draft.one!.start = draft.two!.start = true;
    expect(JSON.parse(reviewPlan(plan, draft).answer)).toEqual([
      { key: "one", title: "Updated", start: true },
      { key: "two", start: false },
    ]);
  });

  it("prevents missing dependencies, duplicate task keys, blank edits and empty selections", () => {
    const plan = [item("one"), item("two", ["one"])];
    const draft = initialPlanDraft(plan);
    draft.one!.include = false;
    expect(reviewPlan(plan, draft)).toMatchObject({ valid: false, missing: true });
    draft.two!.include = false;
    expect(reviewPlan(plan, draft).valid).toBe(false);
    draft.one!.include = true;
    draft.one!.acceptance = " ";
    expect(reviewPlan(plan, draft).valid).toBe(false);
    const duplicates = [item("one"), item("one")];
    expect(reviewPlan(duplicates, initialPlanDraft(duplicates)).valid).toBe(false);
  });

  it("checks the UTF-8 size of the serialized answer", () => {
    const plan = [item("task")];
    const draft = initialPlanDraft(plan);
    draft.task!.deliverable = "项".repeat(2700);
    expect(reviewPlan(plan, draft)).toMatchObject({ tooLarge: true, valid: false });
    draft.task!.deliverable = "x".repeat(2700);
    expect(reviewPlan(plan, draft)).toMatchObject({ tooLarge: false, valid: true });
  });
});
