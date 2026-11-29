import { ApiError } from "@multica/core/api";
import { retryableHandoffStatusError } from "@multica/core/types/workspace-handoff";

// The immutable request survives observer and query replacement within the attempt.
const retryAt = new WeakMap<object, number>();
const maxTimerDelayMs = 2_147_483_647;

function waitForRetry(delay: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, Math.min(delay, maxTimerDelayMs));
    signal.addEventListener("abort", finish, { once: true });
    if (signal.aborted) finish();
  });
}

export async function readHandoffStatus<T>(attempt: object | undefined, signal: AbortSignal, read: () => Promise<T>): Promise<T> {
  if (attempt) {
    for (;;) {
      const remaining = (retryAt.get(attempt) ?? 0) - Date.now();
      if (remaining <= 0) break;
      signal.throwIfAborted();
      await waitForRetry(remaining, signal);
    }
    retryAt.delete(attempt);
  }
  signal.throwIfAborted();
  try {
    return await read();
  } catch (error) {
    if (attempt && !signal.aborted && error instanceof ApiError && retryableHandoffStatusError(error.status)) {
      const delay = error.retryAfterMs;
      if (delay !== undefined && Number.isFinite(delay) && delay > 0) retryAt.set(attempt, Date.now() + delay);
    }
    throw error;
  }
}
