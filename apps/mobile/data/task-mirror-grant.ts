import type { MirrorViewerGrant } from "@multica/core/types/vscreen";

export function maintainTaskMirrorGrant(expiresAt: string, options: {
  readonly signal: AbortSignal;
  readonly connectivity: {
    readonly isOnline: () => boolean;
    readonly subscribe: (listener: (online: boolean) => void) => () => void;
  };
  readonly renew: (signal: AbortSignal) => Promise<Pick<MirrorViewerGrant, "expiresAt"> | null>;
  readonly classifyFailure: (error: unknown) => "retry" | "reconnect" | "terminal";
  readonly retryAfterMs?: (error: unknown) => number | undefined;
  readonly fail: (recoverable: boolean) => void;
}) {
  const { signal, connectivity } = options;
  if (signal.aborted) return;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let refresh: ReturnType<typeof setTimeout> | undefined;
  let due = false;
  let renewing = false;
  let closed = false;
  let deadline = 0;
  let failures = 0;

  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(expiry);
    clearTimeout(refresh);
    unsubscribe();
    signal.removeEventListener("abort", close);
  };
  const finish = (recoverable: boolean) => {
    if (closed) return;
    close();
    options.fail(recoverable);
  };
  const scheduleRefresh = (delay: number) => {
    due = false;
    clearTimeout(refresh);
    refresh = setTimeout(() => {
      due = true;
      void renewDue();
    }, delay);
  };
  const arm = (grantedUntil: string) => {
    const renewedUntil = Date.parse(grantedUntil);
    if (!Number.isFinite(renewedUntil)) return finish(false);
    const shouldRenew = renewedUntil > deadline;
    deadline = renewedUntil;
    failures = 0;
    clearTimeout(expiry);
    const remaining = deadline - Date.now();
    if (remaining <= 0) return finish(true);
    expiry = setTimeout(() => finish(true), remaining);
    if (shouldRenew) scheduleRefresh(Math.max(250, Math.min(12_000, remaining / 2)));
  };
  async function renewDue() {
    if (closed || renewing || !due || !connectivity.isOnline() || Date.now() >= deadline) return;
    due = false;
    renewing = true;
    try {
      const grant = await options.renew(signal);
      if (closed) return;
      if (Date.now() >= deadline) return finish(true);
      if (!grant) return finish(false);
      arm(grant.expiresAt);
    } catch (error) {
      if (closed) return;
      const failure = options.classifyFailure(error);
      if (failure === "reconnect") return finish(true);
      if (failure === "terminal") return finish(false);
      const delay = Math.max(1000 * 2 ** Math.min(failures, 2), options.retryAfterMs?.(error) ?? 0);
      failures += 1;
      if (Date.now() + delay < deadline) scheduleRefresh(delay);
    } finally {
      renewing = false;
    }
  }

  const unsubscribe = connectivity.subscribe((online) => {
    if (online) void renewDue();
  });
  signal.addEventListener("abort", close, { once: true });
  arm(expiresAt);
}
