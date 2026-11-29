import { z } from "zod";
import { workspaceOperationPathSchema } from "./workspace-file-operation";

export const MAX_HANDOFF_STATUS_FAILURES = 3;

export function retryableHandoffStatusError(status: number | undefined): boolean {
  return status === undefined || status === 0 || status === 408 || status === 429 ||
    (status >= 500 && status <= 599 && status !== 501);
}

const runtimeEndpoint = z.object({
  runtime_id: z.string().uuid(),
  path: z.string().min(1).max(4096).optional(),
});
const endpointScope = z.union([
  z.object({ task_id: z.string().uuid(), project_resource_id: z.undefined().optional() }),
  z.object({ project_resource_id: z.string().uuid(), task_id: z.undefined().optional() }),
]);
export const workspaceHandoffSourceSchema = runtimeEndpoint.extend({
  file_id: z.string().uuid(),
  snapshot_id: z.string().optional(),
}).and(endpointScope);
export type WorkspaceHandoffSource = z.infer<typeof workspaceHandoffSourceSchema>;

export const workspaceHandoffRequestSchema = z.object({
  id: z.string().uuid(),
  source: workspaceHandoffSourceSchema,
  destination: runtimeEndpoint.extend({ relative_path: workspaceOperationPathSchema }).and(endpointScope),
  prepare_folder_move: z.literal(true).optional(),
});
export type WorkspaceHandoffRequest = z.infer<typeof workspaceHandoffRequestSchema>;

export const workspaceHandoffProgressSchema = z.object({
  received_bytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  total_bytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
}).refine((progress) => progress.received_bytes <= progress.total_bytes);

const workspaceHandoffReceiptSchema = z.object({
  id: z.string().uuid(),
  state: z.enum(["starting", "receiving", "copied", "failed", "canceled", "unknown", "moved"])
    .or(z.string().min(1).transform(() => "unknown" as const)),
  error: z.string().optional(),
  result: z.object({ moved: z.literal(true) }).optional().catch(undefined),
  progress: workspaceHandoffProgressSchema.optional().catch(undefined),
});
export const workspaceHandoffStatusSchema = workspaceHandoffReceiptSchema
  .refine((receipt) => !["copied", "moved"].includes(receipt.state) || !receipt.error);
export const workspaceHandoffMoveStatusSchema = workspaceHandoffReceiptSchema.refine((receipt) =>
  receipt.state === "unknown" || (receipt.state === "moved" && !receipt.error)
  || (receipt.state === "copied" && !!receipt.error),
);
export type WorkspaceHandoffStatus = z.infer<typeof workspaceHandoffStatusSchema>;

type HandoffReceipt = Pick<WorkspaceHandoffStatus, "state" | "progress">;

export type HandoffDirectoryConfirmation = "copied" | "moved";

export function handoffDirectoryConfirmation(
  state: HandoffReceipt["state"], previous?: HandoffDirectoryConfirmation,
): HandoffDirectoryConfirmation | undefined {
  if (state === "moved" || previous === "moved") return "moved";
  return state === "copied" ? "copied" : previous;
}

export type HandoffStatusActivity = {
  readonly idleReads: number;
  readonly receivedBytes: number;
};

export function handoffStatusActivity(receipt: HandoffReceipt, previousState?: HandoffReceipt["state"], previous?: HandoffStatusActivity): HandoffStatusActivity {
  const previousBytes = previous?.receivedBytes ?? 0;
  const receivedBytes = Math.max(previousBytes, receipt.progress?.received_bytes ?? 0);
  const advanced = receivedBytes > previousBytes || (previousState === "starting" && receipt.state === "receiving");
  return { receivedBytes, idleReads: !previous || advanced ? 0 : previous.idleReads + 1 };
}
