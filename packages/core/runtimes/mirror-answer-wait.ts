import { mirrorSignalingRetryDelay, waitForMirrorSignalingDelay } from "./mirror-signaling";

const negotiationTimeoutMS = 30_000;
const initialRetryMS = 300;
const maximumRetryMS = 2_000;

export class MirrorAnswerTimeout extends Error {
  readonly name = "MirrorAnswerTimeout";

  constructor() {
    super("The mirror answer did not arrive before the negotiation deadline");
  }
}

export async function waitForMirrorStatus<Status, Answer extends RTCSessionDescriptionInit>({
  read, answerFrom, signal: caller,
}: {
  readonly read: (signal: AbortSignal) => Promise<Status>;
  readonly answerFrom: (status: Status) => Answer | undefined;
  readonly signal: AbortSignal;
}): Promise<Answer> {
  const controller = new AbortController();
  const signal = controller.signal;
  const abortCaller = () => controller.abort(caller.reason);
  const timeout = setTimeout(() => controller.abort(new MirrorAnswerTimeout()), negotiationTimeoutMS);
  caller.addEventListener("abort", abortCaller, { once: true });
  if (caller.aborted) abortCaller();
  const requirePending = () => {
    if (caller.aborted) throw caller.reason ?? new DOMException("The mirror answer wait was canceled", "AbortError");
    if (signal.aborted) throw new MirrorAnswerTimeout();
  };
  let retryMS = initialRetryMS;
  try {
    for (;;) {
      requirePending();
      const started = performance.now();
      const result = await read(signal).then(
        (status) => ({ status }),
        (error: unknown) => ({ error }),
      );
      requirePending();

      let remaining: number;
      if ("error" in result) {
        const delay = mirrorSignalingRetryDelay(result.error);
        if (delay === undefined) throw result.error;
        remaining = Math.max(retryMS, delay);
      } else {
        const answer = answerFrom(result.status);
        if (answer) return answer;
        // A server-side wait already spent the retry interval.
        remaining = retryMS - (performance.now() - started);
      }
      retryMS = Math.min(retryMS * 2, maximumRetryMS);
      if (remaining <= 0) continue;
      await waitForMirrorSignalingDelay(Math.min(remaining, negotiationTimeoutMS), signal);
    }
  } catch (error) {
    requirePending();
    throw error;
  } finally {
    clearTimeout(timeout);
    caller.removeEventListener("abort", abortCaller);
  }
}
