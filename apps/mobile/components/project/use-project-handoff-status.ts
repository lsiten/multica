import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { AppState, type AppStateStatus } from "react-native";
import { onlineManager, useQuery } from "@tanstack/react-query";
import { createProjectHandoffStatusPolling, type ProjectHandoffStatusMode } from "@/data/project-handoff-status-polling";
import { runtimeListOptions } from "@/data/queries/runtimes";

const subscribeOnline = (listener: () => void) => onlineManager.subscribe(listener);
const isOnline = () => onlineManager.isOnline();

export function useProjectHandoffStatus({ enabled, workspaceId, attemptId, destinationId, recover, mode, retryAt }: {
  enabled: boolean;
  workspaceId: string;
  attemptId?: string;
  destinationId?: string;
  recover: boolean;
  mode?: ProjectHandoffStatusMode;
  retryAt: () => number | undefined;
}, read: (signal: AbortSignal) => Promise<void>) {
  const polling = useRef<ReturnType<typeof createProjectHandoffStatusPolling> | null>(null);
  const connected = useSyncExternalStore(subscribeOnline, isOnline);
  const { data: destinationStatus } = useQuery({
    ...runtimeListOptions(workspaceId),
    enabled: false,
    select: (runtimes) => runtimes.find(({ id }) => id === destinationId)?.status,
  });
  useEffect(() => {
    const monitor = createProjectHandoffStatusPolling(read, retryAt);
    polling.current = monitor;
    const update = (state: AppStateStatus) => monitor.setForeground(state === "active");
    const subscription = AppState.addEventListener("change", update);
    update(AppState.currentState);
    return () => {
      subscription.remove();
      monitor.setForeground(false);
      polling.current = null;
    };
  }, [attemptId, destinationId, read, retryAt]);
  useEffect(() => polling.current?.setEnabled(enabled), [attemptId, destinationId, enabled, read, retryAt]);
  useEffect(() => {
    polling.current?.setAvailability({ online: connected, destination: destinationStatus, mode }, recover);
  }, [attemptId, destinationId, connected, destinationStatus, recover, mode, read, retryAt]);
  const check = useCallback(() => polling.current?.check(), []);
  const abort = useCallback(() => polling.current?.abort(), []);
  return { check, abort };
}
