// @vitest-environment node
import { describe, it, expect } from "vitest";
import {
  ProjectExecutionScopeBindingsSchema,
  ProjectSupervisionConfigSchema,
  sameScopeBindings,
  supervisionReason,
  validSupervision,
} from "./coordination";

describe("execution scope and project supervision", () => {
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
