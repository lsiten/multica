import { waitForWorkspacePeerConnectivity, type WorkspacePeerConnectivity } from "../api/workspace-peer-connectivity";

const iceConfigWindowMs = 20_000;
const iceConfigRetryFloorMs = 1_000;
const unsentOfferWindowMs = 10_000;

export class MirrorIceConfigUnavailable extends Error {
  readonly name = "MirrorIceConfigUnavailable";

  constructor() {
    super("The mirror ICE configuration is temporarily unavailable");
  }
}

export function mirrorSignalingRetryDelay(error: unknown): number | undefined {
  if (error instanceof TypeError || (error instanceof Error && error.name === "TimeoutError")) return 0;
  if (!(error instanceof Error) || error.name !== "ApiError" ||
    !("status" in error) || typeof error.status !== "number" ||
    ![0, 408, 429, 500, 502, 503, 504].includes(error.status)) return undefined;

  return "retryAfterMs" in error && typeof error.retryAfterMs === "number" && Number.isFinite(error.retryAfterMs)
    ? error.retryAfterMs
    : 0;
}

export function waitForMirrorSignalingDelay(delay: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, delay);
    signal.addEventListener("abort", finish, { once: true });
    if (signal.aborted) finish();
  });
}

export async function sendMirrorOfferWhenOnline<T>({
  send, signal, connectivity,
}: {
  readonly send: () => Promise<T>;
  readonly signal: AbortSignal;
  readonly connectivity: WorkspacePeerConnectivity;
}): Promise<T> {
  const deadline = Date.now() + unsentOfferWindowMs;
  if (!connectivity.isOnline()) await waitForWorkspacePeerConnectivity(connectivity, deadline, signal);
  if (signal.aborted) throw signal.reason ?? new DOMException("The mirror offer was canceled", "AbortError");
  if (Date.now() >= deadline || !connectivity.isOnline()) {
    throw new DOMException("The mirror offer expired while waiting for connectivity", "TimeoutError");
  }
  return send();
}

export async function readMirrorIceConfig<T>({
  read, signal: owner, connectivity,
}: {
  readonly read: (signal: AbortSignal) => Promise<T>;
  readonly signal: AbortSignal;
  readonly connectivity: WorkspacePeerConnectivity;
}): Promise<T> {
  const controller = new AbortController();
  const signal = controller.signal;
  const deadline = Date.now() + iceConfigWindowMs;
  const stop = () => controller.abort();
  const timeout = setTimeout(stop, iceConfigWindowMs);
  owner.addEventListener("abort", stop, { once: true });
  const requirePending = () => {
    if (owner.aborted) throw owner.reason ?? new DOMException("The mirror configuration read was canceled", "AbortError");
    if (signal.aborted || Date.now() >= deadline) throw new MirrorIceConfigUnavailable();
  };
  try {
    for (let retried = false; ; retried = true) {
      requirePending();
      await waitForWorkspacePeerConnectivity(connectivity, deadline, signal);
      requirePending();
      try {
        const config = await read(signal);
        requirePending();
        return config;
      } catch (error) {
        requirePending();
        const retryAfter = mirrorSignalingRetryDelay(error);
        if (retryAfter === undefined) throw error;
        const delay = Math.max(iceConfigRetryFloorMs, retryAfter);
        // A new automatic viewer attempt must not bypass a server wait.
        if (retried || Date.now() + delay >= deadline) throw new MirrorIceConfigUnavailable();
        await waitForMirrorSignalingDelay(delay, signal);
      }
    }
  } finally {
    clearTimeout(timeout);
    owner.removeEventListener("abort", stop);
  }
}
