import type { QueryClient, QueryKey } from "@tanstack/react-query";
import type { EnvironmentOperationStatus } from "../types/environment-operations";

type Receipt = Pick<EnvironmentOperationStatus, "id" | "status" | "workspaceId" | "runtimeId">;

export function environmentTerminal(row?: Pick<Receipt, "status">) {
  return !!row && ["completed", "cancelled", "failed", "interrupted"].includes(row.status);
}

export function pendingEnvironmentTerminals(
  rows: readonly (EnvironmentOperationStatus | undefined)[],
  workspace: string,
  runtime: string,
  confirmed: ReadonlySet<string>,
) {
  const pending = new Map<string, EnvironmentOperationStatus>();
  for (const row of rows) {
    if (row && row.workspaceId === workspace && row.runtimeId === runtime &&
      environmentTerminal(row) && !confirmed.has(row.id) && !pending.has(row.id)) {
      pending.set(row.id, row);
    }
  }
  return [...pending.values()];
}

// A terminal history entry and a terminal detail carry the same identity.
// Discard older in-flight reads before updating detail or refreshing resources.
// Inactive archive views stay stale and read on demand when opened.
export async function refreshEnvironmentResources(
  client: QueryClient,
  prefix: QueryKey,
  terminals: readonly EnvironmentOperationStatus[],
) {
  const resources = ["inventory", "archives"].map((name) => ({ queryKey: [...prefix, name], exact: true }));
  const details = terminals.map((row) => ({ row, queryKey: [...prefix, "operation", row.id] }));
  await Promise.all([
    ...resources.map((filter) => client.cancelQueries(filter)),
    ...details.map(({ queryKey }) => client.cancelQueries({ queryKey, exact: true })),
  ]);
  for (const { row, queryKey } of details) {
    if (client.getQueryState(queryKey)) {
      client.setQueryData<EnvironmentOperationStatus>(queryKey, (current) =>
        environmentTerminal(current) ? current : row,
      );
    }
  }
  await Promise.all(resources.map((filter) => client.invalidateQueries(filter, { throwOnError: true })));
  return resources.every((filter) => {
    const query = client.getQueryCache().find(filter);
    return !query?.isActive() || (query.state.status === "success" && !query.state.isInvalidated);
  });
}

// Keep pending ids separate from confirmed ids. Errors and paused requests
// remain retryable on the next history poll or a manual refresh.
export class EnvironmentRefresh {
  private readonly confirmed = new Set<string>();
  private readonly inFlight = new Set<string>();

  constructor(readonly workspace: string, readonly runtime: string) {}

  has(id: string) { return this.confirmed.has(id); }

  observe(client: QueryClient, prefix: QueryKey, rows: readonly (EnvironmentOperationStatus | undefined)[]) {
    const pending = pendingEnvironmentTerminals(rows, this.workspace, this.runtime, this.confirmed)
      .filter((row) => !this.inFlight.has(row.id));
    if (!pending.length) return;
    for (const row of pending) this.inFlight.add(row.id);
    return refreshEnvironmentResources(client, prefix, pending).then((confirmed) => {
      if (!confirmed) return false;
      for (const row of pending) this.confirmed.add(row.id);
      // Reconcile the operation list too when detail finished first.
      void client.invalidateQueries({ queryKey: [...prefix, "operations"], exact: true });
      return true;
    }).catch(() => false).finally(() => {
      for (const row of pending) this.inFlight.delete(row.id);
    });
  }
}
