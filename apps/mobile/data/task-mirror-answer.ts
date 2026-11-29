import { waitForMirrorStatus } from "@multica/core/runtimes/mirror-answer-wait";
import type { VscreenMirrorSession } from "@multica/core/types/vscreen";

type TaskMirrorAnswer = Pick<VscreenMirrorSession, "state" | "answer">;

class TaskMirrorAnswerUnavailable extends Error {
  readonly name = "TaskMirrorAnswerUnavailable";

  constructor() {
    super("The task mirror is unavailable");
  }
}

function answerFrom(status: TaskMirrorAnswer | null) {
  if (!status || (status.state !== "offered" && status.state !== "answered")) {
    throw new TaskMirrorAnswerUnavailable();
  }
  return status.answer;
}

export async function waitForTaskMirrorAnswer(options: {
  readonly initial: TaskMirrorAnswer;
  readonly read: (signal: AbortSignal) => Promise<TaskMirrorAnswer | null>;
  readonly signal: AbortSignal;
}) {
  const { initial, read, signal } = options;
  if (signal.aborted) throw signal.reason ?? new DOMException("The mirror answer wait was canceled", "AbortError");
  return answerFrom(initial) ?? waitForMirrorStatus({ read, answerFrom, signal });
}
