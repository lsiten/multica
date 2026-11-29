import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ApiError, api } from "@multica/core/api";
import { rememberGitHandoffAttempt, settleGitHandoffAttempt, useGitHandoffAttemptStore } from "@multica/core/chat";
import type { WorkspaceGitHandoffRequest, WorkspaceGitHandoffStatus } from "@multica/core/types/workspace-git-handoff";
import { handoffStatusActivity, MAX_HANDOFF_STATUS_FAILURES, retryableHandoffStatusError, type HandoffStatusActivity } from "@multica/core/types/workspace-handoff";
import { useHandoffStatusAvailability, useHandoffStatusVisibility, useRecoverHandoffStatus, useSuspendHandoffStatus } from "./use-handoff-status-visibility";
import { readHandoffStatus } from "./handoff-status-backoff";

const maxIdleStatusReads = 30;
type ObservedReceipt = WorkspaceGitHandoffStatus & HandoffStatusActivity;

function active(receipt: WorkspaceGitHandoffStatus | undefined) {
  return receipt?.state === "starting" || receipt?.state === "receiving";
}

function rejected(error: unknown) {
  return error instanceof ApiError && [400, 401, 403, 404, 405, 409, 422, 501].includes(error.status);
}

export function useGitHandoff(wsId: string, open: boolean, scope: string) {
  const client = useQueryClient();
  const entry = useGitHandoffAttemptStore((state) => state[scope]);
  const attempt = entry?.request;
  const id = attempt?.id ?? "";
  const key = (receiptId: string) => ["git-handoff", wsId, scope, receiptId] as const;
  const setReceipt = (receipt: WorkspaceGitHandoffStatus) =>
    client.setQueryData(key(receipt.id), { ...receipt, ...handoffStatusActivity(receipt) });
  const start = useMutation({
    mutationFn: ({ request }: { request: WorkspaceGitHandoffRequest; replay: boolean }) => api.startWorkspaceGitHandoff(wsId, request),
    onSuccess: (receipt, { request }) => {
      setReceipt(receipt);
      settleGitHandoffAttempt(scope, request.id, "confirmed");
    },
    onError: (error, { request, replay }) => {
      settleGitHandoffAttempt(scope, request.id, rejected(error) ? (replay ? "replay_rejected" : "rejected") : "unconfirmed");
    },
    networkMode: "always",
    retry: false,
  });
  const cancelKey = ["git-handoff-cancel", wsId, scope, id] as const;
  const canceling = useIsMutating({ mutationKey: cancelKey, exact: true }) > 0;
  const stop = useMutation({
    mutationKey: cancelKey,
    mutationFn: async (receiptId: string) => {
      await client.cancelQueries({ queryKey: key(receiptId), exact: true });
      return api.cancelWorkspaceGitHandoff(wsId, receiptId);
    },
    onSuccess: setReceipt,
    networkMode: "always",
    retry: false,
  });
  const busy = entry?.phase === "sending" || canceling;
  const startRejected = entry?.phase === "rejected";
  const startUnconfirmed = entry?.phase === "unconfirmed" || entry?.phase === "replay_rejected";
  const observing = useHandoffStatusVisibility(open);
  const destinationRuntime = attempt?.destination.runtime_id;
  const { apiOnline, transferAvailable: statusAvailable } = useHandoffStatusAvailability(wsId, destinationRuntime);
  const status = useQuery({
    queryKey: key(id),
    queryFn: async ({ signal }) => {
      const previous = client.getQueryData<ObservedReceipt>(key(id));
      const receipt = await readHandoffStatus(attempt, signal, () => api.getWorkspaceGitHandoff(wsId, id, signal));
      return { ...receipt, ...handoffStatusActivity(receipt, previous?.state, previous) };
    },
    enabled: observing && statusAvailable && !!id && !busy && !startRejected,
    staleTime: Infinity,
    refetchOnMount: ({ state }) => active(state.data) || state.data?.state === "unknown" ? "always" : true,
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
    networkMode: "always",
    retry: (failures, error) => statusAvailable && failures + 1 < MAX_HANDOFF_STATUS_FAILURES &&
      active(client.getQueryData(key(id))) && retryableHandoffStatusError(error instanceof ApiError ? error.status : undefined),
    retryDelay: (failures) => 1000 * 2 ** failures,
    refetchInterval: ({ state }) => statusAvailable && state.data && active(state.data) && state.data.idleReads < maxIdleStatusReads && !state.error
      ? Math.min(5000, 1000 * 2 ** Math.min(3, state.dataUpdateCount - 1))
      : false,
  });
  const receipt = status.data;
  const recoveryKey = JSON.stringify([wsId, scope, id, destinationRuntime]);
  const canRecover = observing && !!id && !busy && !startRejected &&
    (active(receipt) || (startUnconfirmed && !receipt));
  useSuspendHandoffStatus(observing && apiOnline, statusAvailable, "git-handoff", wsId, scope, id,
    active(receipt) || receipt?.state === "unknown");
  useRecoverHandoffStatus(recoveryKey, statusAvailable, canRecover, status.refetch);
  useRecoverHandoffStatus(recoveryKey, apiOnline, canRecover && !statusAvailable, status.refetch);
  const readingStopped = receipt && active(receipt) && (receipt.idleReads >= maxIdleStatusReads || status.isError);
  const unconfirmed = (stop.isError && active(receipt)) || readingStopped;
  const state = startRejected ? "failed"
    : unconfirmed ? "unknown" : receipt?.state ?? "unknown";

  function submit(request: WorkspaceGitHandoffRequest) {
    if (busy || !rememberGitHandoffAttempt(scope, request)) return;
    stop.reset();
    start.mutate({ request, replay: request.id === id });
  }

  return {
    attempt,
    state,
    receipt,
    submit,
    busy,
    checking: status.isFetching,
    canCancel: !!id && !busy && (active(receipt) || (startUnconfirmed && !receipt)),
    cancel: () => stop.mutate(id),
    canCheck: !!id && !busy && state === "unknown",
    check: () => void status.refetch({ cancelRefetch: false }),
    canRetry: entry?.phase === "unconfirmed" && !receipt,
    retry: () => { if (attempt) submit(attempt); },
  };
}
