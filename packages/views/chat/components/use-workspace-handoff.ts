"use client";

import { useEffect, useRef } from "react";
import { api, ApiError } from "@multica/core/api";
import { useAuthStore } from "@multica/core/auth";
import { rememberWorkspaceHandoffAttempt, updateWorkspaceHandoffAttempt, useWorkspaceHandoffAttemptStore } from "@multica/core/chat";
import {
  handoffDirectoryConfirmation, handoffStatusActivity, MAX_HANDOFF_STATUS_FAILURES, retryableHandoffStatusError,
  type HandoffDirectoryConfirmation, type HandoffStatusActivity, type WorkspaceHandoffRequest, type WorkspaceHandoffStatus,
} from "@multica/core/types/workspace-handoff";
import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useHandoffStatusAvailability, useHandoffStatusVisibility, useRecoverHandoffStatus, useSuspendHandoffStatus } from "./use-handoff-status-visibility";
import { readHandoffStatus } from "./handoff-status-backoff";
import { refreshWorkspaceDirectoryChanges } from "./workspace-directory-changes";

const MAX_IDLE_STATUS_READS = 30;
type ObservedReceipt = WorkspaceHandoffStatus & HandoffStatusActivity & { directoryConfirmation?: HandoffDirectoryConfirmation };

function active(status: WorkspaceHandoffStatus | undefined) {
  return status?.state === "starting" || status?.state === "receiving";
}

function definitiveRequestError(error: unknown) {
  return error instanceof ApiError && [400, 401, 403, 404, 409, 422, 501].includes(error.status);
}

export function useWorkspaceHandoff(wsId: string, open: boolean, { intent, scope, sourcePath, accountId }: {
  readonly intent: "copy" | "move";
  readonly scope: string;
  readonly sourcePath: string;
  readonly accountId?: string;
}) {
  const queryClient = useQueryClient();
  const attempt = useWorkspaceHandoffAttemptStore((state) => state[scope]);
  const request = attempt?.request;
  const id = request?.id ?? "";
  const autoFinish = useRef(false);
  const statusKey = (id: string) => ["workspace-handoff", wsId, scope, id] as const;
  const refreshForReceipt = (receipt: WorkspaceHandoffStatus): HandoffDirectoryConfirmation | undefined => {
    const previous = queryClient.getQueryData<ObservedReceipt>(statusKey(receipt.id))?.directoryConfirmation;
    const confirmation = handoffDirectoryConfirmation(receipt.state, previous);
    if (confirmation === previous) return previous;
    if (accountId && useAuthStore.getState().user?.id !== accountId) return previous;
    const original = useWorkspaceHandoffAttemptStore.getState()[scope];
    if (original?.request.id !== receipt.id) return previous;
    const { source, destination } = original.request;
    const origin = { ...source, paths: [original.sourcePath] };
    const target = { ...destination, paths: [destination.relative_path] };
    const changes = confirmation === "copied" ? [target] : previous === "copied" ? [origin] : [origin, target];
    void refreshWorkspaceDirectoryChanges(queryClient, wsId, changes);
    return confirmation;
  };
  const setReceipt = (receipt: WorkspaceHandoffStatus) => {
    const directoryConfirmation = refreshForReceipt(receipt);
    queryClient.setQueryData<ObservedReceipt>(statusKey(receipt.id), { ...receipt, ...handoffStatusActivity(receipt), directoryConfirmation });
  };
  const start = useMutation({
    mutationFn: ({ input }: { input: WorkspaceHandoffRequest; replay: boolean }) => intent === "move"
      ? api.startWorkspaceHandoff(wsId, input, "move")
      : api.startWorkspaceHandoff(wsId, input),
    onSuccess: (receipt, { input }) => {
      setReceipt(receipt);
      updateWorkspaceHandoffAttempt(scope, input.id, { phase: "confirmed" });
    },
    onError: (error, { input, replay }) => {
      const phase = definitiveRequestError(error) ? (replay ? "replay_rejected" : "rejected") : "unconfirmed";
      updateWorkspaceHandoffAttempt(scope, input.id, { phase });
    },
    networkMode: "always",
    retry: false,
  });
  const cancelKey = ["workspace-handoff-cancel", wsId, scope, id] as const;
  const finishKey = ["workspace-handoff-finish", wsId, scope, id] as const;
  const canceling = useIsMutating({ mutationKey: cancelKey, exact: true }) > 0;
  const finishing = useIsMutating({ mutationKey: finishKey, exact: true }) > 0;
  const cancel = useMutation({
    mutationKey: cancelKey,
    mutationFn: async (id: string) => {
      await queryClient.cancelQueries({ queryKey: statusKey(id), exact: true });
      return api.cancelWorkspaceHandoff(wsId, id);
    },
    onSuccess: setReceipt,
    networkMode: "always",
    retry: false,
  });
  const finish = useMutation({
    mutationKey: finishKey,
    mutationFn: async (id: string) => {
      await queryClient.cancelQueries({ queryKey: statusKey(id), exact: true });
      return api.completeWorkspaceHandoffMove(wsId, id);
    },
    onSuccess: (receipt, receiptId) => {
      setReceipt(receipt);
      updateWorkspaceHandoffAttempt(scope, receiptId, { finishUnknown: receipt.state === "unknown" });
    },
    onError: (error, receiptId) => {
      if (!definitiveRequestError(error) || (error instanceof ApiError && error.status === 409)) {
        updateWorkspaceHandoffAttempt(scope, receiptId, { finishUnknown: true });
      }
    },
    networkMode: "always",
    retry: false,
  });
  const completeMove = finish.mutate;
  const busy = attempt?.phase === "sending" || canceling || finishing;
  // A rejection of a replay cannot rule out admission of the original request.
  const startRejected = attempt?.phase === "rejected";
  const startUnconfirmed = attempt?.phase === "unconfirmed" || attempt?.phase === "replay_rejected";
  const observing = useHandoffStatusVisibility(open);
  const destinationRuntime = request?.destination.runtime_id;
  const { apiOnline, transferAvailable: transferStatusAvailable } = useHandoffStatusAvailability(wsId, destinationRuntime);
  // An admitted move can have a durable receipt while both runtimes are offline.
  const statusAvailable = attempt?.finishUnknown ? apiOnline : transferStatusAvailable;
  const status = useQuery({
    queryKey: statusKey(id),
    queryFn: async ({ signal }) => {
      const previous = queryClient.getQueryData<ObservedReceipt>(statusKey(id));
      const receipt = await readHandoffStatus(request, signal, () => api.getWorkspaceHandoff(wsId, id, signal));
      const directoryConfirmation = signal.aborted ? previous?.directoryConfirmation : refreshForReceipt(receipt);
      return { ...receipt, ...handoffStatusActivity(receipt, previous?.state, previous), directoryConfirmation };
    },
    enabled: observing && statusAvailable && !!id && !busy && !startRejected,
    staleTime: Infinity,
    refetchOnMount: ({ state }) => active(state.data) || state.data?.state === "unknown" ||
      (attempt?.finishUnknown && state.data?.state !== "moved") ? "always" : true,
    retry: (failures, error) => statusAvailable && failures + 1 < MAX_HANDOFF_STATUS_FAILURES &&
      active(queryClient.getQueryData(statusKey(id))) && retryableHandoffStatusError(error instanceof ApiError ? error.status : undefined),
    retryDelay: (failures) => 800 * 2 ** failures,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchInterval: ({ state }) => transferStatusAvailable && state.data && active(state.data) && state.data.idleReads < MAX_IDLE_STATUS_READS && !state.error
      ? Math.min(5000, 800 * 2 ** Math.min(3, state.dataUpdateCount - 1))
      : false,
  });
  const receipt = status.data;
  const recoveryKey = JSON.stringify([wsId, scope, id, destinationRuntime]);
  const canRecover = observing && !!id && !busy && !startRejected;
  const canRecoverTransfer = canRecover && !attempt?.finishUnknown && (active(receipt) || (startUnconfirmed && !receipt));
  useSuspendHandoffStatus(observing && apiOnline, statusAvailable, "workspace-handoff", wsId, scope, id,
    active(receipt) || receipt?.state === "unknown" || !!attempt?.finishUnknown);
  useRecoverHandoffStatus(recoveryKey, transferStatusAvailable, canRecoverTransfer, status.refetch);
  useRecoverHandoffStatus(recoveryKey, apiOnline,
    (canRecoverTransfer && !transferStatusAvailable) ||
    (canRecover && !!attempt?.finishUnknown && receipt?.state !== "moved"), status.refetch, observing && finishing);
  const readingStopped = receipt && active(receipt) && (receipt.idleReads >= MAX_IDLE_STATUS_READS || status.isError);
  const state = startRejected ? "failed"
    : (receipt && !readingStopped ? receipt.state : "unknown");

  useEffect(() => {
    if (!open) autoFinish.current = false;
    if (open && transferStatusAvailable && id && state === "copied" && autoFinish.current) {
      autoFinish.current = false;
      completeMove(id);
    }
  }, [completeMove, id, open, state, transferStatusAvailable]);

  const sourceReceiptUnknown = receipt?.error === "workspace_handoff_source_unconfirmed";
  const sourceUnknown = state !== "moved" && (!!attempt?.finishUnknown || sourceReceiptUnknown);
  const retained = state === "copied" && !sourceUnknown && (!!receipt?.error || finish.isError);
  const sourceChanged = receipt?.error === "workspace_handoff_source_changed"
    || receipt?.error === "workspace_handoff_source_rejected"
    || receipt?.error === "workspace_handoff_source_operation_mismatch";
  function submit(input: WorkspaceHandoffRequest, cancellable: boolean, finalize = false) {
    if (busy || !rememberWorkspaceHandoffAttempt(scope, { request: input, sourcePath, cancellable })) return;
    autoFinish.current = finalize && intent === "move";
    finish.reset();
    cancel.reset();
    start.mutate({ input, replay: input.id === id });
  }

  return {
    request,
    submit,
    state,
    directMove: state === "moved" && receipt?.result?.moved === true,
    progress: state === "receiving" ? receipt?.progress : undefined,
    errorCode: receipt?.error,
    busy,
    finishing,
    sourceUnknown,
    retained,
    canFinish: intent === "move" && !busy && !sourceChanged && (state === "copied" || sourceUnknown),
    finishMove: () => { autoFinish.current = false; completeMove(id); },
    pauseMove: () => { autoFinish.current = false; },
    canRetryStart: attempt?.phase === "unconfirmed" && !receipt,
    retryStart: () => { if (attempt) submit(attempt.request, attempt.cancellable); },
    canCheckStatus: !!id && !startRejected && (state === "unknown" || sourceUnknown),
    checkStatus: () => void status.refetch({ cancelRefetch: false }),
    checkingStatus: status.isFetching,
    canCancel: !!attempt?.cancellable && (active(receipt) || (startUnconfirmed && !receipt)),
    cancel: () => { autoFinish.current = false; cancel.mutate(id); },
    cancelUnconfirmed: cancel.isError && (active(receipt) || state === "unknown"),
  };
}
