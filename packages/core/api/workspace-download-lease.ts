import { waitForWorkspacePeerConnectivity, type WorkspacePeerConnectivity } from "./workspace-peer-connectivity";

const leaseTtlMs = 60_000;
const renewIntervalMs = 25_000;
const firstRenewMarginMs = 15_000;
const renewRequestTimeoutMs = 8_000;

export class WorkspaceDownloadLeaseExpired extends Error {
  readonly name = "WorkspaceDownloadLeaseExpired";

  constructor() {
    super("Workspace download authorization expired");
  }
}

export async function cancelWorkspaceDownloadSession({ connectivity, deadline, signal, isCurrent, cancel }: {
  readonly connectivity: WorkspacePeerConnectivity;
  readonly deadline: number;
  readonly signal: AbortSignal;
  readonly isCurrent: () => boolean;
  readonly cancel: () => Promise<void>;
}): Promise<void> {
  if (signal.aborted || !isCurrent()) return;
  if (!connectivity.isOnline()) {
    if (!Number.isFinite(deadline) || Date.now() >= deadline) return;
    await waitForWorkspacePeerConnectivity(connectivity, deadline, signal);
    if (Date.now() >= deadline || signal.aborted || !isCurrent() || !connectivity.isOnline()) return;
  }
  await cancel().catch(() => undefined);
}

export function startWorkspaceDownloadLease({
  expiresAt, signal, connectivity, renew, httpStatus, retryAfterMs, failed,
}: {
  readonly expiresAt: string | undefined;
  readonly signal: AbortSignal;
  readonly connectivity: WorkspacePeerConnectivity;
  readonly renew: (signal: AbortSignal) => Promise<void>;
  readonly httpStatus: (error: unknown) => number | undefined;
  readonly retryAfterMs?: (error: unknown) => number | undefined;
  readonly failed: (error: unknown) => void;
}): (() => number) | undefined {
  if (!expiresAt || signal.aborted) return;
  let deadline = Date.parse(expiresAt);
  let attempts = 0;
  let stopped = false;
  let scheduled: ReturnType<typeof setTimeout> | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let requestTimeout: ReturnType<typeof setTimeout> | undefined;
  let request: AbortController | undefined;

  const stop = () => {
    stopped = true;
    clearTimeout(scheduled);
    clearTimeout(expiry);
    clearTimeout(requestTimeout);
    signal.removeEventListener("abort", stop);
    request?.abort();
  };
  const fail = (error: unknown) => {
    stop();
    failed(error);
  };
  const expire = () => fail(new WorkspaceDownloadLeaseExpired());
  const armExpiry = () => {
    clearTimeout(expiry);
    expiry = setTimeout(expire, Math.max(0, deadline - Date.now()));
  };
  const schedule = (delay: number) => {
    if (Date.now() + delay < deadline) scheduled = setTimeout(() => void attempt(), delay);
  };
  async function attempt() {
    await waitForWorkspacePeerConnectivity(connectivity, deadline, signal);
    if (stopped) return;
    const startedAt = Date.now();
    if (startedAt >= deadline) return expire();
    const controller = new AbortController();
    request = controller;
    requestTimeout = setTimeout(() => controller.abort(), Math.min(renewRequestTimeoutMs, deadline - startedAt));
    try {
      await renew(controller.signal);
      if (stopped) return;
      if (Date.now() >= deadline) return expire();
      // Acknowledged renewals are 204s. The server grants 60 seconds when
      // admitting the request, so the client's request start is conservative.
      deadline = Math.max(deadline, startedAt + leaseTtlMs);
      attempts = 0;
      armExpiry();
      schedule(renewIntervalMs);
    } catch (error) {
      if (stopped) return;
      if (Date.now() >= deadline) return expire();
      const status = httpStatus(error);
      const retryable = status === undefined
        ? controller.signal.aborted || error instanceof TypeError || (error instanceof Error && error.name === "TimeoutError")
        : status === 0 || status === 408 || status === 429 || (status >= 500 && status <= 599 && status !== 501);
      if (!retryable) return fail(error);
      const delay = Math.max(1000 * 2 ** Math.min(attempts, 2), retryAfterMs?.(error) ?? 0);
      attempts++;
      schedule(delay);
    } finally {
      clearTimeout(requestTimeout);
      request = undefined;
    }
  }
  if (!Number.isFinite(deadline) || deadline <= Date.now()) {
    expire();
    return;
  }
  signal.addEventListener("abort", stop, { once: true });
  armExpiry();
  schedule(Math.max(0, Math.min(renewIntervalMs, deadline - Date.now() - firstRenewMarginMs)));
  return () => deadline;
}
