import { ApiError, vscreenErrorReason, type VscreenApi } from "@multica/core/api";
import type { VscreenViewerSession } from "@multica/core/types";
import { MirrorVideoError, type MirrorVideoCallbacks } from "./video-session-types";
import { MirrorAnswerTimeout, waitForMirrorStatus } from "./mirror-answer-wait";

export async function waitForMirrorAnswer(options: {
  readonly api: Pick<VscreenApi, "getMirrorSession">;
  readonly viewer: VscreenViewerSession;
  readonly signal: AbortSignal;
  readonly quality: MirrorVideoCallbacks["quality"];
}): Promise<RTCSessionDescriptionInit> {
  try {
    return await waitForMirrorStatus({
      signal: options.signal,
      read: (signal) => options.api.getMirrorSession(options.viewer, { signal, waitForAnswer: true }),
      answerFrom: (session) => {
        if (session?.state === "closed" || session?.state === "expired")
          throw new MirrorVideoError("viewer_revoked");
        if (!session || (session.state !== "offered" && session.state !== "answered"))
          throw new MirrorVideoError(session?.failureReason ?? "transport");
        if (session.videoQuality) options.quality?.(session.videoQuality);
        return session.answer;
      },
    });
  } catch (error) {
    if (error instanceof MirrorAnswerTimeout) throw new MirrorVideoError("negotiation_timeout");
    if (error instanceof ApiError && [401, 403, 404, 409].includes(error.status))
      throw new MirrorVideoError(vscreenErrorReason(error) ?? "viewer_revoked");
    throw error;
  }
}
