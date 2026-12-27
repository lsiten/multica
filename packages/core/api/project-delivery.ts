import { z } from "zod";

const id = z.string().uuid();
const dueDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const nonnegative = z.number().int().nonnegative();

export const deliveryItemSchema = z.object({
  issue_id: id,
  required: z.boolean(),
  identifier: z.string().optional().catch(undefined),
});

export const deliveryRevisionSchema = z.object({
  id,
  revision: z.number().int().positive(),
  title: z.string(),
  due_date: dueDate,
  state: z.enum(["open", "closed", "unknown"]).catch("unknown"),
  scope: z.array(deliveryItemSchema),
  reason: z.string(),
  changed_by: id,
  recorded_at: z.string(),
});

export const issueWorkflowHandoffSchema = z.object({
  id,
  issue_id: id,
  identifier: z.string(),
  title: z.string(),
  assignee_type: z.string(),
  assignee_id: id.optional().catch(undefined),
  state: z.enum(["sent", "accepted", "unavailable", "unknown"]).catch("unknown"),
  sent_at: z.string(),
  current_run_id: id.optional().catch(undefined),
  previous_run_id: id.optional().catch(undefined),
  attachment_count: nonnegative.default(0),
  can_accept: z.boolean().default(false).catch(false),
});

export const projectDeliverySchema = z.object({
  workspace_id: id.optional(),
  project_id: id.optional(),
  batches: z.array(z.object({
    current: deliveryRevisionSchema,
    baseline: deliveryRevisionSchema,
    risks: z.array(z.object({
      kind: z.string(),
      issue_id: id.optional(),
      identifier: z.string().optional(),
      title: z.string().optional(),
      requirement_ids: z.array(id),
      review_id: id.optional().catch(undefined),
      reviewer_id: id.optional().catch(undefined),
    })),
  })),
  requirements: z.array(z.object({
    id,
    identifier: z.string(),
    title: z.string(),
    phase: z.string(),
    has_draft: z.boolean().default(false),
    assignee_type: z.enum(["agent", "member", "squad", ""]).optional().catch(undefined),
    assignee_id: id.optional().catch(undefined),
    due_date: dueDate.optional().catch(undefined),
    child_count: nonnegative.optional().catch(undefined),
    review_id: id.optional().catch(undefined),
    reviewer_id: id.optional().catch(undefined),
  })),
  handoffs: z.array(issueWorkflowHandoffSchema).default([]),
  queue: z.array(z.object({
    id,
    identifier: z.string(),
    title: z.string(),
    required_deliveries: nonnegative,
    due_date: dueDate.optional(),
  })).default([]),
  acceptance_waiting: nonnegative.default(0),
  start_limit: nonnegative.default(0),
  can_manage: z.boolean().default(false).catch(false),
});

export const deliveryHistorySchema = z.object({
  revisions: z.array(deliveryRevisionSchema),
  has_more: z.boolean(),
});

export type DeliveryHistory = z.infer<typeof deliveryHistorySchema>;
export type DeliveryItem = z.infer<typeof deliveryItemSchema>;
export type DeliveryRevision = z.infer<typeof deliveryRevisionSchema>;
export type ProjectDelivery = z.infer<typeof projectDeliverySchema>;
export type IssueWorkflowHandoff = z.infer<typeof issueWorkflowHandoffSchema>;
export type SaveDelivery = Omit<DeliveryRevision, "id" | "revision" | "changed_by" | "recorded_at" | "state"> & {
  readonly id?: string;
  readonly expected_revision: number;
  readonly state: "open" | "closed";
};
export interface MoveDelivery {
  readonly from_id: string;
  readonly to_id: string;
  readonly issue_id: string;
  readonly from_revision: number;
  readonly to_revision: number;
  readonly reason: string;
}

export function confirmsDeliverySave(revision: DeliveryRevision, input: SaveDelivery): boolean {
  return (!input.id || input.id === revision.id) && revision.revision === input.expected_revision + 1 &&
    revision.state === input.state && revision.title === input.title.trim() && revision.due_date === input.due_date &&
    revision.scope.length === input.scope.length && input.scope.every((item) =>
      revision.scope.some((entry) => entry.issue_id === item.issue_id && entry.required === item.required));
}

export function confirmsDeliveryMove(revisions: DeliveryRevision[], input: MoveDelivery): boolean {
  const source = revisions.find((entry) => entry.id === input.from_id);
  const destination = revisions.find((entry) => entry.id === input.to_id);
  return revisions.length === 2 && !!source && !!destination && source.id !== destination.id &&
    source.revision === input.from_revision + 1 && destination.revision === input.to_revision + 1 &&
    !source.scope.some((entry) => entry.issue_id === input.issue_id) &&
    destination.scope.some((entry) => entry.issue_id === input.issue_id);
}

export function deliveryReadiness(batch: DeliveryRevision, requirements: ProjectDelivery["requirements"]) {
  const required = batch.scope.filter((item) => item.required);
  const accepted = new Set(requirements.filter((item) => item.phase === "accepted").map((item) => item.id));
  return { total: required.length, accepted: batch.state === "closed"
    ? required.length : required.filter((item) => accepted.has(item.issue_id)).length };
}
