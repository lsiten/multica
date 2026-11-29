const statusIntervalMs = 2500;
const maxTimerDelayMs = 2_147_483_647;
export type ProjectHandoffStatusMode = "transfer" | "finishing-move" | "move-receipt";

export function createProjectHandoffStatusPolling(
  read: (signal: AbortSignal) => Promise<void>,
  retryAt: () => number | undefined = () => undefined,
) {
  let enabled = false;
  let foreground: boolean | undefined;
  let connected = true;
  let destinationStatus: "online" | "offline" | undefined;
  let mode: ProjectHandoffStatusMode = "transfer";
  let recoveryPending = false;
  let recoverOnForeground = false;
  let checkPending = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let request: AbortController | undefined;

  const available = () => connected && (mode !== "transfer" || destinationStatus !== "offline");
  const waitRemaining = () => Math.max(0, (retryAt() ?? 0) - Date.now());

  function schedule() {
    clearTimeout(timer);
    if (!foreground || request || mode === "finishing-move" || !connected) return;
    const requested = checkPending || recoveryPending;
    if (!requested && !(enabled && mode === "transfer" && available())) return;
    const delay = Math.max(waitRemaining(), requested ? 0 : statusIntervalMs);
    if (delay === 0) readStatus();
    else timer = setTimeout(readStatus, Math.min(delay, maxTimerDelayMs));
  }

  function readStatus() {
    if (!foreground || !connected || mode === "finishing-move" || request) return;
    if (waitRemaining() > 0) {
      schedule();
      return;
    }
    checkPending = false;
    recoveryPending = false;
    clearTimeout(timer);
    const controller = new AbortController();
    request = controller;
    const settled = () => {
      if (request !== controller) return;
      request = undefined;
      schedule();
    };
    void read(controller.signal).then(settled, settled);
  }

  return {
    setEnabled(value: boolean) {
      enabled = value;
      schedule();
    },
    setForeground(value: boolean) {
      if (foreground === value) return;
      const returning = foreground === false && value;
      foreground = value;
      if (!value) request?.abort();
      if (returning && recoverOnForeground && connected) recoveryPending = true;
      schedule();
    },
    setAvailability({ online, destination, mode: nextMode = "transfer" }: {
      readonly online: boolean;
      readonly destination: typeof destinationStatus;
      readonly mode?: ProjectHandoffStatusMode;
    }, recover: boolean) {
      const wasAvailable = available();
      const wasConnected = connected;
      connected = online;
      destinationStatus = destination;
      mode = nextMode;
      recoverOnForeground = recover;
      if (!connected || (wasAvailable && !available())) request?.abort();
      if (!recover || !connected) recoveryPending = false;
      else if (!wasConnected || (mode === "transfer" && !wasAvailable && available())) recoveryPending = true;
      schedule();
    },
    check() {
      if (!foreground || !connected || mode === "finishing-move" || request) return;
      checkPending = true;
      schedule();
    },
    abort() {
      checkPending = false;
      recoveryPending = false;
      clearTimeout(timer);
      request?.abort();
    },
  };
}
