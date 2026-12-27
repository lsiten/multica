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
  // Missing on earlier servers. Do not offer a scope the server cannot enforce.
  goal_mode: z.enum(["project", "delivery"]).optional().catch(undefined),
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
    goal_state: z.enum(["project", "no_required_delivery", "delivery_active", "awaiting_acceptance", "delivery_complete", "delivery_blocked"]).optional().catch(undefined),
    required_total: z.number().int().nonnegative().optional().catch(undefined),
    required_remaining: z.number().int().nonnegative().optional().catch(undefined),
    acceptance_waiting: z.number().int().nonnegative().optional().catch(undefined),
    acceptance_requested: z.number().int().nonnegative().optional().catch(undefined),
    excluded_issues: z.number().int().nonnegative().optional().catch(undefined),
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

export function confirmsSupervisionSave(saved: SupervisionDraft, draft: SupervisionDraft) {
  return saved.revision === draft.revision + 1 &&
    saved.enabled === draft.enabled &&
    (draft.config.goal_mode === undefined || saved.config.goal_mode === draft.config.goal_mode);
}

export function deliveryGoalProgress(snapshot: Pick<ProjectSupervision["snapshot"], "required_total" | "required_remaining">) {
  const { required_total: total, required_remaining: remaining } = snapshot;
  if (!total || remaining === undefined || remaining < 0 || remaining > total) return null;
  return { accepted: total - remaining, total };
}

type GoalSnapshot = Pick<ProjectSupervision["snapshot"],
  "goal_state" | "required_total" | "required_remaining" | "acceptance_waiting">;

export function deliveryGoalStatus(snapshot: GoalSnapshot) {
  const state = snapshot.goal_state;
  if (state === "no_required_delivery") return snapshot.required_total === 0 ? state : undefined;
  const progress = deliveryGoalProgress(snapshot);
  if (!progress) return undefined;
  if (state === "delivery_complete") return progress.accepted === progress.total ? state : undefined;
  if (progress.accepted === progress.total) return undefined;
  if (state === "awaiting_acceptance" && snapshot.acceptance_waiting) return state;
  return state === "delivery_blocked" ? state : undefined;
}

// Keep server reason codes out of the UI when a newer server sends an
// unfamiliar state. The category is still available on older clients.
export function supervisionIssueReason(reason: string) {
  switch (reason) {
    case "triage":
    case "explicit_backlog":
    case "status_not_ready":
    case "dependency":
    case "explicit_block":
    case "no_active_run":
    case "awaiting_acceptance":
      return reason;
    default:
      return undefined;
  }
}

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

export function supervisionReason(
  view: Pick<ProjectSupervision, "last_reason" | "last_task_status"> & { snapshot?: GoalSnapshot },
) {
  const { last_task_status: status, snapshot } = view;
  let reason = view.last_reason;
  // The previous check may predate a reopened requirement, a batch move or
  // a scope switch. Preserve operational blockers independently of the goal.
  if (snapshot?.goal_state && ["delivery_complete", "delivery_blocked", "no_required_delivery", "awaiting_acceptance"].includes(reason)) {
    if (snapshot.goal_state !== "project" || reason !== "awaiting_acceptance" || !snapshot.acceptance_waiting) {
      reason = deliveryGoalStatus(snapshot) ?? "waiting";
    }
  }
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
      "delivery_complete",
      "delivery_blocked",
      "no_required_delivery",
      "awaiting_acceptance",
    ].includes(reason)
  )
    return reason;
  if (["queued", "deferred"].includes(status)) return "coordination_queued";
  if (["running", "dispatched", "waiting_local_directory"].includes(status)) return "coordination_active";
  return ["coordination_active", "coordination_queued"].includes(reason) ? "waiting" : reason;
}
