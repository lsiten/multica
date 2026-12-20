import { z } from "zod";
import type {
  ProjectExecutionScopeBindings,
  ProjectSupervision,
  ProjectSupervisionConfig,
} from "../types/project";

export const ProjectExecutionScopeBindingsSchema = z
  .object({
    sources: z
      .array(z.object({ agent_id: z.string(), source: z.string(), squad_id: z.string().optional() }))
      .default([]),
    agent_ids: z
      .array(z.string())
      .nullable()
      .transform((value) => value ?? []),
    squad_ids: z
      .array(z.string())
      .nullable()
      .transform((value) => value ?? []),
    auto_agent_ids: z.preprocess((value) => value ?? [], z.array(z.string()).default([])),
    inherited_agent_ids: z.preprocess((value) => value ?? [], z.array(z.string()).default([])),
    effective_agent_ids: z.preprocess((value) => value ?? [], z.array(z.string()).default([])),
  })
  .loose();

export const ProjectSupervisionConfigSchema = z.object({
  auto_advance: z.boolean().default(false),
  max_in_flight: z.number().int().positive().default(3),
  batch_size: z.number().int().positive().default(3),
  scan_interval_seconds: z.number().int().positive().default(300),
  stale_after_seconds: z.number().int().positive().default(900),
  no_progress_limit: z.number().int().positive().default(3),
  ready_statuses: z.array(z.string()).default(["todo"]),
});
export const ProjectSupervisionSchema = z.object({
  project_id: z.string(),
  workspace_id: z.string(),
  enabled: z.boolean(),
  config: ProjectSupervisionConfigSchema,
  revision: z.number().int().nonnegative(),
  dirty_version: z.number().int().nonnegative(),
  handled_version: z.number().int().nonnegative(),
  checked_version: z.number().int().nonnegative().default(0),
  last_reason: z.string().default(""),
  no_progress_count: z.number().int().nonnegative().default(0),
  last_task_id: z.string().nullable().default(null),
  last_task_status: z.string().default(""),
  next_check_at: z.string().nullable().default(null),
  last_checked_at: z.string().nullable().default(null),
  last_result: z
    .object({
      decision: z.string().optional(),
      summary: z.string().optional(),
      wait_reason: z.string().optional(),
      verified_actions: z.number().optional(),
    })
    .default({}),
  snapshot: z.object({
    counts: z.object({
      ready: z.number().nonnegative(),
      unassigned: z.number().nonnegative(),
      executing: z.number().nonnegative(),
      review: z.number().nonnegative(),
      blocked: z.number().nonnegative(),
      paused: z.number().nonnegative(),
      stalled: z.number().nonnegative(),
    }),
    issues: z
      .array(
        z.object({
          id: z.string(),
          identifier: z.string(),
          title: z.string(),
          status: z.string(),
          revision: z.number(),
          assignee_type: z.string(),
          assignee_id: z.string().nullable(),
          category: z.string(),
          reason: z.string(),
          active_runs: z.number(),
          age_seconds: z.number(),
        }),
      )
      .default([]),
    fingerprint: z.string(),
    oldest_ready_seconds: z.number().nonnegative(),
    actionable: z.number().nonnegative(),
  }),
});

export type ScopeBindings = Pick<ProjectExecutionScopeBindings, "agent_ids" | "squad_ids">;
export type ScopeDraft = { base: ScopeBindings; value: ScopeBindings };

export function scopeBindingsUpdate({ base, value }: ScopeDraft) {
  return {
    agent_ids: value.agent_ids,
    squad_ids: value.squad_ids,
    expected: { agent_ids: base.agent_ids, squad_ids: base.squad_ids },
  };
}

export type SupervisionDraft = Pick<ProjectSupervision, "enabled" | "config" | "revision">;

function sameIds(actual: string[], expected: string[]) {
  const left = new Set(actual);
  const right = new Set(expected);
  return left.size === right.size && [...right].every((id) => left.has(id));
}

export function sameScopeBindings(actual: ScopeBindings, expected: ScopeBindings) {
  return sameIds(actual.agent_ids, expected.agent_ids) && sameIds(actual.squad_ids, expected.squad_ids);
}

export const supervisionFields = [
  "max_in_flight",
  "batch_size",
  "scan_interval_seconds",
  "stale_after_seconds",
  "no_progress_limit",
] as const;

export function validSupervision(config: ProjectSupervisionConfig) {
  const ready = config.ready_statuses;
  return (
    supervisionFields.every((key) => Number.isSafeInteger(config[key])) &&
    config.max_in_flight >= 1 &&
    config.max_in_flight <= 100 &&
    config.batch_size >= 1 &&
    config.batch_size <= config.max_in_flight &&
    config.scan_interval_seconds >= 60 &&
    config.scan_interval_seconds <= 3600 &&
    config.stale_after_seconds >= 60 &&
    config.stale_after_seconds <= 86400 &&
    config.no_progress_limit >= 1 &&
    config.no_progress_limit <= 10 &&
    ready.length > 0 &&
    ready.length <= 20 &&
    new Set(ready).size === ready.length &&
    ready.every((key) => !["", "backlog", "triage", "done", "cancelled"].includes(key))
  );
}

export function supervisionReason(view: Pick<ProjectSupervision, "last_reason" | "last_task_status">) {
  const { last_reason: reason, last_task_status: status } = view;
  if (
    !status ||
    [
      "needs_human",
      "runtime_offline",
      "runtime_upgrade_required",
      "permission_denied",
      "authority_revoked",
      "no_agent_lead",
      "project_ended",
    ].includes(reason)
  )
    return reason;
  if (["queued", "deferred"].includes(status)) return "coordination_queued";
  if (["running", "dispatched", "waiting_local_directory"].includes(status)) return "coordination_active";
  return ["coordination_active", "coordination_queued"].includes(reason) ? "waiting" : reason;
}
