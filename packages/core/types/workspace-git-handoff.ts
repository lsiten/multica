import { z } from "zod";
import { workspaceHandoffProgressSchema } from "./workspace-handoff";

const id = z.string().uuid().refine((value) => value === value.toLowerCase());
export const gitHandoffOidSchema = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const endpointSchema = z.object({
  runtime_id: id,
  repository_resource_id: id,
  path: z.string().min(1).max(4096).optional(),
}).and(z.union([
  z.object({ task_id: id, project_resource_id: z.undefined().optional() }),
  z.object({ project_resource_id: id, task_id: z.undefined().optional() }),
]));

export const workspaceGitHandoffCapability = "workspace-git-handoff-v1";
export const workspaceGitHandoffRequestSchema = z.object({
  id,
  source: endpointSchema,
  destination: endpointSchema,
  base_oid: gitHandoffOidSchema,
  head_oid: gitHandoffOidSchema,
}).refine((request) => request.base_oid.length === request.head_oid.length
  && request.base_oid !== request.head_oid && request.source.runtime_id !== request.destination.runtime_id);
export type WorkspaceGitHandoffRequest = z.infer<typeof workspaceGitHandoffRequestSchema>;

export const workspaceGitHandoffStatusSchema = z.object({
  id,
  state: z.enum(["starting", "receiving", "copied", "failed", "canceled", "unknown"])
    .or(z.string().min(1).transform(() => "unknown" as const)),
  isolated_ref: z.string().optional(),
  error: z.string().optional(),
  progress: workspaceHandoffProgressSchema.optional().catch(undefined),
}).refine((receipt) => receipt.state === "copied"
  ? receipt.isolated_ref === `refs/multica/handoffs/${receipt.id}` && !receipt.error
  : receipt.isolated_ref === undefined);
export type WorkspaceGitHandoffStatus = z.infer<typeof workspaceGitHandoffStatusSchema>;
