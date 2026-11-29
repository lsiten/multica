import { useEffect, useRef, useSyncExternalStore } from "react";
import { focusManager, onlineManager, useQuery, useQueryClient } from "@tanstack/react-query";
import { runtimeListOptions } from "@multica/core/runtimes/queries";

const subscribe = (listener: () => void) => focusManager.subscribe(listener);
const isFocused = () => focusManager.isFocused();
const serverFocused = () => true;
const subscribeOnline = (listener: () => void) => onlineManager.subscribe(listener);
const isOnline = () => onlineManager.isOnline();

export function useHandoffStatusVisibility(open: boolean) {
  const foreground = useSyncExternalStore(subscribe, isFocused, serverFocused);
  return open && foreground;
}

export function useHandoffStatusAvailability(workspaceId: string, runtimeId: string | undefined) {
  const online = useSyncExternalStore(subscribeOnline, isOnline, serverFocused);
  const { data: destination } = useQuery({
    ...runtimeListOptions(workspaceId),
    enabled: false,
    select: (runtimes) => runtimes.find((runtime) => runtime.id === runtimeId)?.status,
  });
  return { apiOnline: online, transferAvailable: online && destination !== "offline" };
}

export function useRecoverHandoffStatus(
  key: string, available: boolean, enabled: boolean,
  refetch: (options: { cancelRefetch: boolean }) => Promise<unknown>,
  waitForMoveResponse = false,
) {
  const previous = useRef<{ key: string; available: boolean; waiting: boolean }>(undefined);
  useEffect(() => {
    const current = previous.current;
    const recovered = current?.key === key && available && (!current.available || current.waiting);
    previous.current = { key, available, waiting: recovered && waitForMoveResponse };
    if (recovered && enabled && !waitForMoveResponse) void refetch({ cancelRefetch: false });
  }, [key, available, enabled, refetch, waitForMoveResponse]);
}

export function useSuspendHandoffStatus(
  observing: boolean, available: boolean, kind: "workspace-handoff" | "git-handoff", workspaceId: string, scope: string, id: string, needsReceipt: boolean,
) {
  const client = useQueryClient();
  useEffect(() => {
    if ((observing && available) || !id) return;
    const filter = {
      queryKey: [kind, workspaceId, scope, id],
      exact: true,
      type: "inactive" as const,
    };
    void client.cancelQueries(filter);
    // Reopening an observer with an unresolved receipt should fetch once,
    // even when the dialog never unmounted and its query uses staleTime: Infinity.
    if (needsReceipt) void client.invalidateQueries({ ...filter, refetchType: "none" });
  }, [client, observing, available, kind, workspaceId, scope, id, needsReceipt]);
}
