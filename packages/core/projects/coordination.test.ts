// @vitest-environment node
import { describe, it, expect } from "vitest";
import {
  ProjectExecutionScopeBindingsSchema,
  ProjectSupervisionConfigSchema,
  confirmsSupervisionSave,
  deliveryGoalProgress,
  deliveryGoalStatus,
  sameScopeBindings,
  supervisionIssueReason,
  supervisionReason,
  validSupervision,
} from "./coordination";

describe("execution scope and project supervision", () => {
  it("distinguishes a prerequisite from an explicit pause without exposing future reason codes", () => {
    expect(supervisionIssueReason("dependency")).toBe("dependency");
    expect(supervisionIssueReason("explicit_block")).toBe("explicit_block");
    expect(supervisionIssueReason("new_server_reason")).toBeUndefined();
    expect(supervisionIssueReason("")).toBeUndefined();
  });

  it("requires an explicit scope acknowledgement and preserves older server support", () => {
    const config = ProjectSupervisionConfigSchema.parse({ goal_mode: "delivery" });
    const draft = { config, enabled: true, revision: 2 };
    const saved = { ...draft, revision: 3 };
    expect(confirmsSupervisionSave(saved, draft)).toBe(true);
    expect(confirmsSupervisionSave({ ...saved, revision: 4 }, draft)).toBe(false);
    expect(confirmsSupervisionSave({ ...saved, config: { ...config, goal_mode: "project" } }, draft)).toBe(false);
    const legacy = ProjectSupervisionConfigSchema.parse({});
    expect(legacy.goal_mode).toBeUndefined();
    expect(ProjectSupervisionConfigSchema.parse({ goal_mode: "newer" }).goal_mode).toBeUndefined();
    expect(confirmsSupervisionSave({ ...saved, config: legacy }, draft)).toBe(false);
    expect(confirmsSupervisionSave({ ...saved, config: legacy }, { ...draft, config: legacy })).toBe(true);
    expect(supervisionReason({ last_reason: "delivery_complete", last_task_status: "queued" })).toBe("delivery_complete");
  });

  it("does not show a completed target for empty or incomplete counts", () => {
    expect(deliveryGoalProgress({ required_total: 0, required_remaining: 0 })).toBeNull();
    expect(deliveryGoalProgress({ required_total: 2 })).toBeNull();
    expect(deliveryGoalProgress({ required_total: 1, required_remaining: 2 })).toBeNull();
    expect(deliveryGoalProgress({ required_total: 3, required_remaining: 1 })).toEqual({ total: 3, accepted: 2 });
  });

  it("uses current delivery facts when a previously completed goal reopens", () => {
    const previous = { last_reason: "delivery_complete", last_task_status: "completed" };
    const active = { goal_state: "delivery_active" as const, required_total: 3, required_remaining: 1 };
    expect(supervisionReason({ ...previous, snapshot: active })).toBe("waiting");
    expect(supervisionReason({ ...previous, snapshot: { ...active, goal_state: "delivery_blocked" } })).toBe("delivery_blocked");
    expect(supervisionReason({ ...previous, snapshot: { ...active, goal_state: "project" } })).toBe("waiting");
    expect(supervisionReason({ ...previous, snapshot: active, last_reason: "authority_revoked" })).toBe("authority_revoked");
    expect(deliveryGoalStatus({ ...active, goal_state: "delivery_complete" })).toBeUndefined();
    expect(deliveryGoalStatus({ ...active, goal_state: "delivery_complete", required_remaining: 0 })).toBe("delivery_complete");
    expect(deliveryGoalStatus({ goal_state: "delivery_complete" })).toBeUndefined();
    expect(deliveryGoalStatus({ goal_state: "no_required_delivery", required_total: 0 })).toBe("no_required_delivery");
    expect(supervisionReason({ ...previous, last_reason: "awaiting_acceptance",
      snapshot: { goal_state: "project", acceptance_waiting: 1 } })).toBe("awaiting_acceptance");
  });
  it("compares direct grants by kind and identity regardless of order", () => {
    const draft = { agent_ids: ["a", "b"], squad_ids: ["s"] };
    const response = ProjectExecutionScopeBindingsSchema.parse({
      agent_ids: ["b", "a"],
      squad_ids: ["s"],
      effective_agent_ids: ["a", "b", "inherited"],
    });
    expect(sameScopeBindings(response, draft)).toBe(true);
    expect(sameScopeBindings({ agent_ids: ["a", "s"], squad_ids: ["b"] }, draft)).toBe(false);
    expect(ProjectExecutionScopeBindingsSchema.safeParse({ sources: [] }).success).toBe(false);
    expect(ProjectExecutionScopeBindingsSchema.parse({ agent_ids: null, squad_ids: null })).toMatchObject({
      agent_ids: [],
      squad_ids: [],
      inherited_agent_ids: [],
      sources: [],
    });
  });

  it("checks the server policy limits including custom ready statuses", () => {
    const defaults = ProjectSupervisionConfigSchema.parse({});
    expect(validSupervision(defaults)).toBe(true);
    expect(validSupervision({ ...defaults, ready_statuses: ["custom"] })).toBe(true);
    for (const change of [
      { max_in_flight: 101 },
      { batch_size: 4 },
      { scan_interval_seconds: 59 },
      { stale_after_seconds: 86401 },
      { no_progress_limit: 0 },
      { no_progress_limit: 1.5 },
      { ready_statuses: [] },
      { ready_statuses: ["todo", "todo"] },
      { ready_statuses: ["done"] },
      { ready_statuses: ["triage"] },
      { ready_statuses: ["backlog"] },
    ])
      expect(validSupervision({ ...defaults, ...change })).toBe(false);
  });

  it("preserves a reason requiring human action even when the last task was queued", () => {
    expect(supervisionReason({ last_reason: "authority_revoked", last_task_status: "queued" })).toBe(
      "authority_revoked",
    );
    expect(supervisionReason({ last_reason: "", last_task_status: "deferred" })).toBe("coordination_queued");
  });
});
