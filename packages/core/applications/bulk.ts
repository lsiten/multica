import type { ApplicationBoard, ApplicationInstance, ApplicationOperationRequest } from "./schema";
import { applicationRequestKey, type ApplicationRequestKey } from "./request-key";

export interface ApplicationBulkOperationItem {
  readonly applicationId: string;
  readonly revision: number;
  readonly runtimeId: string;
}

export interface ApplicationBulkOperationResult {
  readonly succeeded: readonly string[];
  readonly failed: readonly { readonly item: ApplicationBulkOperationItem; readonly error: string }[];
}

export class ApplicationBulkOperationError extends Error {
  constructor(readonly result: ApplicationBulkOperationResult) {
    super("Some application operations failed");
    this.name = "ApplicationBulkOperationError";
  }
}

export type BulkAction = "start" | "stop" | "restart";

export function currentBulkSelection(
  board: ApplicationBoard,
  workspaceId: string,
  visible: readonly ApplicationInstance[],
  selected: Readonly<Record<string, ApplicationBulkOperationItem>>,
) {
  const result = new Map<string, ApplicationBulkOperationItem>();
  for (const instance of visible) {
    const item = selected[instance.id];
    if (
      !item ||
      !instance.can_manage ||
      instance.workspace_id !== workspaceId ||
      instance.application_id !== item.applicationId ||
      instance.runtime_id !== item.runtimeId
    )
      continue;
    const app = board.applications.find(
      (entry) => entry.workspace_id === workspaceId && entry.id === item.applicationId,
    );
    if (app && app.revision === item.revision) result.set(instance.id, item);
  }
  return result;
}

export async function enqueueBulk(
  workspaceId: string,
  input: { action: BulkAction; items: readonly ApplicationBulkOperationItem[]; force?: boolean },
  receipts: Map<string, ApplicationRequestKey>,
  enqueue: (id: string, request: ApplicationOperationRequest) => Promise<{ id: string }>,
  createId?: () => string,
): Promise<ApplicationBulkOperationResult> {
  const results = await Promise.allSettled(
    input.items.map(async (item) => {
      const { applicationId, runtimeId, revision } = item;
      const key = JSON.stringify([workspaceId, applicationId, runtimeId]);
      const request = {
        action: input.action,
        revision,
        runtime_id: runtimeId,
        force: input.action !== "start" && !!input.force,
      };
      const receipt = applicationRequestKey(
        receipts.get(key) ?? null,
        { workspaceId, applicationId, request },
        createId,
      );
      receipts.set(key, receipt);
      const response = await enqueue(applicationId, { ...request, idempotency_key: receipt.key });
      if (receipts.get(key) === receipt) receipts.delete(key);
      return response.id;
    }),
  );
  const succeeded: string[] = [];
  const failed: Array<{ item: ApplicationBulkOperationItem; error: string }> = [];
  results.forEach((result, index) => {
    const item = input.items[index];
    if (!item) return;
    if (result.status === "fulfilled") succeeded.push(result.value);
    else
      failed.push({
        item,
        error: result.reason instanceof Error ? result.reason.message : "Operation failed",
      });
  });
  return { succeeded, failed };
}
