import type { WorkspaceHandoffStatus } from "@multica/core/types/workspace-handoff";

type Receipt = Pick<WorkspaceHandoffStatus, "id" | "state" | "progress">;

export function retainHandoffProgress<R extends Receipt>(receipt: R, previous?: Receipt): R {
  if (receipt.state !== "receiving" || previous?.state !== "receiving" || previous.id !== receipt.id) return receipt;
  const last = previous.progress;
  if (!last) return receipt;
  const next = receipt.progress;
  return !next || (next.total_bytes === last.total_bytes && next.received_bytes < last.received_bytes)
    ? { ...receipt, progress: last } : receipt;
}
