import { z } from "zod";
import { workspaceOperationPathSchema } from "../types/workspace-file-operation";

export const WORKSPACE_ITEM_CAPABILITY = "workspace-item-v1";
export const WORKSPACE_REVIEW_PEER_CAPABILITY = "workspace-review-peer-v1";
export const WORKSPACE_REVIEW_PREVIEW_CAPABILITY = "workspace-review-preview-v1";
export const WORKSPACE_REVIEW_PREVIEW_RANGES_CAPABILITY = "workspace-review-preview-ranges-v1";
export const WORKSPACE_REVIEW_SEARCH_CAPABILITY = "workspace-review-search-v1";
export const workspaceContentRevisionSchema = z.string().regex(/^[0-9a-f]{64}$/);

export const workspaceItemRequestSchema = z.strictObject({
  runtime_id: z.uuid(),
  task_id: z.uuid().optional(),
  project_resource_id: z.uuid().optional(),
  path: z.string().min(1).max(4096).optional(),
  relative_path: workspaceOperationPathSchema,
}).refine((input) => !!input.task_id !== !!input.project_resource_id);

export const workspaceItemSchema = z.object({
  path: workspaceOperationPathSchema,
  directory: z.boolean(),
  size: z.int().nonnegative().optional(),
  content_revision: workspaceContentRevisionSchema.optional(),
  file_id: z.uuid(),
  directory_id: z.string().regex(/^[0-9a-f]{64}$/),
  directory_revision: z.int().nonnegative(),
}).refine((item) => !item.directory || (item.size === undefined && item.content_revision === undefined));

export type WorkspaceItemRequest = z.input<typeof workspaceItemRequestSchema>;
export type WorkspaceItem = z.infer<typeof workspaceItemSchema>;

export class WorkspaceItemContractError extends Error {
  readonly name = "WorkspaceItemContractError";

  constructor() {
    super("Invalid selected workspace item");
  }
}
