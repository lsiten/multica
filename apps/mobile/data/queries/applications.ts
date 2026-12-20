import { useEffect } from "react";
import type { ApplicationOperation, ApplicationOperationRequest } from "@multica/core/applications/schema";
import { queryOptions, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { create } from "zustand";
import type { ApplicationFilters } from "@multica/core/applications/filters";
import { applicationRequestKey } from "@multica/core/applications/request-key";
import { useWSSubscriptions } from "@/lib/use-ws-subscriptions";
import { useWorkspaceStore } from "@/data/workspace-store";
import { useAuthStore } from "@/data/auth-store";
import { api } from "@/data/api";
import { currentSessionEpoch, sessionEpochChanged, subscribeSessionEpoch } from "@/data/session-epoch";

export const applicationKeys = {
  all: (ws: string) => ["applications", ws] as const,
  board: (ws: string) => ["applications", ws, "board"] as const,
  operation: (ws: string, user: string, app: string, id: string) =>
    ["applications", ws, "operation", user, app, id] as const,
  history: (ws: string, id: string) => ["applications", ws, "revisions", id] as const,
};

type Tracked = { app: string; id: string; runtime: string; signature?: string };
const empty: Tracked[] = [];
const useTracked = create<Record<string, Tracked[]>>(() => ({}));
const ownerKey = (ws: string, user: string) => JSON.stringify([ws, user]);
const isTerminal = (receipt: ApplicationOperation) =>
  !receipt.sync_pending && ["completed", "partial", "cancelled", "failed"].includes(receipt.state);

function accessLost(error: unknown) {
  return error instanceof Error && "status" in error && [401,403,404,410].includes(Number(error.status));
}

// A board refresh may lag behind an id-specific receipt. Prefer terminal
// evidence and never regress a running or cancelling operation to queued.
export function latestReceipt(previous: ApplicationOperation | undefined, next: ApplicationOperation) {
  if (!previous || previous.id !== next.id) return next;
  const rank = (op: ApplicationOperation) => isTerminal(op) ? 5 : op.sync_pending ? 4 :
    op.state === "cancelling" ? 3 : op.state === "running" ? 2 : op.state === "queued" ? 1 : 0;
  return rank(previous) > rank(next) ? previous : next;
}

// Keep only the idempotency key between sheets. A lost response must not
// become a second operation when the member comes back to the same action.
const unresolved = new Map<string, string>();

export async function submitApplicationRequest(
  ws: string,
  user: string,
  app: string,
  input: ApplicationOperationRequest | { cancel: string },
) {
  if ("cancel" in input) return api.applicationOperation(ws, app, input);
  const { signature } = applicationRequestKey(
    null,
    { workspaceId: ws, applicationId: app, request: input },
    () => input.idempotency_key,
  );
  const scope = JSON.stringify([user, signature]);
  const key = unresolved.get(scope) ?? input.idempotency_key;
  unresolved.set(scope, key);
  const operation = await api.applicationOperation(ws, app, { ...input, idempotency_key: key });
  if (unresolved.get(scope) === key) unresolved.delete(scope);
  return operation;
}

export function useSubmitApplication(ws: string) {
  const user = useAuthStore((s) => s.user?.id);
  const client = useQueryClient();
  return async (app: string, input: ApplicationOperationRequest | { cancel: string }) => {
    const epoch = currentSessionEpoch();
    if (
      !user ||
      useAuthStore.getState().user?.id !== user ||
      useWorkspaceStore.getState().currentWorkspaceId !== ws
    ) {
      throw new Error("Application context changed");
    }
    const key = ownerKey(ws, user);
    const signature = "cancel" in input ? undefined : applicationRequestKey(
      null, { workspaceId: ws, applicationId: app, request: input }, () => input.idempotency_key,
    ).signature;
    if (signature) {
      const tracked = useTracked.getState()[key]?.find((item) => item.signature === signature);
      if (tracked) {
        const query = client.getQueryState<ApplicationOperation>(applicationKeys.operation(ws, user, app, tracked.id));
        if (accessLost(query?.error)) throw new Error("Operation no longer accessible");
        // Reopening a sheet or repeating a bulk selection must not start
        // the same operation again during a temporary polling failure.
        if (query?.data && !isTerminal(query.data)) return query.data;
      }
    }
    const receipt = await submitApplicationRequest(ws, user, app, input);
    if (sessionEpochChanged(epoch) || useAuthStore.getState().user?.id !== user) return receipt;
    const queryKey = applicationKeys.operation(ws, user, app, receipt.id);
    await client.cancelQueries({ queryKey, exact: true });
    if (sessionEpochChanged(epoch) || useAuthStore.getState().user?.id !== user) return receipt;
    client.setQueryData<ApplicationOperation>(queryKey, (old) => latestReceipt(old, receipt));
    useTracked.setState((state) => ({
      [key]: [
        { app, id: receipt.id, runtime: receipt.snapshot.root_runtime_id,
          signature: signature ?? state[key]?.find((item) => item.id === receipt.id)?.signature },
        ...(state[key] ?? []).filter((item) => item.id !== receipt.id),
      ],
    }));
    return receipt;
  };
}

export function operationOptions(ws: string, user: string, tracked: Tracked) {
  return queryOptions({
    queryKey: applicationKeys.operation(ws, user, tracked.app, tracked.id),
    queryFn: async ({ signal, client, queryKey }) => {
      const operation = await api.getApplicationOperation(ws, tracked.app, tracked.id, signal);
      if (operation.snapshot.root_runtime_id !== tracked.runtime)
        throw new Error("Operation runtime changed");
      return latestReceipt(client.getQueryData<ApplicationOperation>(queryKey), operation);
    },
    retry: false,
    staleTime: 2000,
    refetchInterval: (query) =>
      accessLost(query.state.error) ? false : query.state.status === "error"
        ? 30000
        : query.state.data && isTerminal(query.state.data)
          ? false
          : 3000,
  });
}

function useTrackedReceipts(ws: string, user: string) {
  const tracked = useTracked((state) => state[ownerKey(ws, user)] ?? empty);
  const results = useQueries({ queries: tracked.map((item) => operationOptions(ws, user, item)) });
  const receipts: ApplicationOperation[] = [];
  const stale = new Map<string, number>();
  const denied = new Set<string>();
  results.forEach((result, i) => {
    const id = tracked[i]!.id;
    if (accessLost(result.error)) {
      denied.add(id);
      return;
    }
    if (!result.data) return;
    receipts.push(result.data);
    if (result.isError || result.isPaused) stale.set(id, result.dataUpdatedAt);
  });
  return { receipts, stale, denied };
}

export const boardOptions = (ws: string) =>
  queryOptions({
    queryKey: applicationKeys.board(ws),
    queryFn: ({ signal }) => api.applicationBoard(ws, signal),
    enabled: !!ws,
    staleTime: 5000,
    refetchInterval: (q) =>
      q.state.data?.operations.some((op) => ["queued", "running", "cancelling"].includes(op.state))
        ? 5000
        : 30000,
  });

export function useApplicationBoard() {
  const ws = useWorkspaceStore((s) => s.currentWorkspaceId ?? "");
  const slug = useWorkspaceStore((s) => s.currentWorkspaceSlug);
  const user = useAuthStore((s) => s.user?.id ?? null);
  const result = useQuery(boardOptions(ws));
  const { receipts, stale, denied } = useTrackedReceipts(ws, user ?? "");
  const rows = new Map(result.data?.operations.map((op) => [op.id, op]));
  for (const id of denied) rows.delete(id);
  if (result.data) {
    const allowed = new Set(result.data.applications.map((app) => app.id));
    for (const op of receipts) {
      const previous = rows.get(op.id);
      if (!allowed.has(op.application_id)) continue;
      const receipt = latestReceipt(previous, op);
      rows.set(op.id, receipt);
      if (isTerminal(receipt)) stale.delete(op.id);
    }
  }
  const board = {
    ...result,
    data: user && result.data && !accessLost(result.error)
      ? {
          ...result.data,
          operations: [...rows.values()].sort(
            (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at),
          ),
        }
      : undefined,
  };
  const qc = useQueryClient();
  const refresh = () => qc.invalidateQueries({ queryKey: applicationKeys.all(ws) });
  return { ws, slug, user, board, refresh, stale, denied };
}

export const emptyFilters: ApplicationFilters = {
  projectId: "all",
  runtimeIds: null,
  search: "",
  status: "all",
  kind: "all",
  publication: "all",
};
export const useApplicationFilters = create<{ filters: Record<string, ApplicationFilters> }>(() => ({
  filters: {},
}));
subscribeSessionEpoch(() => {
  unresolved.clear();
  useTracked.setState({}, true);
  useApplicationFilters.setState({ filters: {} });
});

export function useApplicationsRealtime() {
  const qc = useQueryClient();
  const workspace = useWorkspaceStore((s) => s.currentWorkspaceId ?? "");
  const account = useAuthStore((s) => s.user?.id ?? "");
  const { receipts } = useTrackedReceipts(workspace, account);
  const terminal = JSON.stringify(receipts.filter(isTerminal).map((op) => op.id));
  useEffect(() => {
    if (terminal === "[]" || !workspace || !account) return;
    const key = ownerKey(workspace, account);
    const epoch = currentSessionEpoch();
    // Keep the receipt visible until a committed board refresh contains it.
    const queryKey = applicationKeys.board(workspace);
    void qc.cancelQueries({ queryKey }).then(() => qc.invalidateQueries({ queryKey })).then(() => {
      if (sessionEpochChanged(epoch)) return;
      const board = qc.getQueryData<Awaited<ReturnType<typeof api.applicationBoard>>>(
        applicationKeys.board(workspace),
      );
      const confirmed = new Set(board?.operations.filter(isTerminal).map((op) => op.id));
      useTracked.setState((state) => ({
        [key]: (state[key] ?? []).filter((item) => !confirmed.has(item.id)),
      }));
    });
  }, [terminal, workspace, account, qc]);
  useWSSubscriptions(
    (ws, id) => {
      const refresh = () => {
        void qc.invalidateQueries({ queryKey: applicationKeys.all(id) });
      };
      return [
        ws.on("application:changed", (event) => {
          if (event.workspace_id === id) refresh();
        }),
        ws.onReconnect(refresh),
      ];
    },
    [qc],
  );
}
