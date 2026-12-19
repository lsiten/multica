"use client";

import { useEffect, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  chatMessagesOptions,
  pendingChatTaskOptions,
  taskMessagesOptions,
} from "@multica/core/chat/queries";
import { Button } from "@multica/ui/components/ui/button";
import { buildTimeline } from "../../../common/task-transcript/build-timeline";
import { redactSecrets } from "../../../common/task-transcript/redact";
import { useT } from "../../../i18n";

export interface MirrorAgentRunRef {
  readonly sessionId: string;
  readonly taskId: string;
  readonly message: string;
}

const bubbleClass = "max-w-full whitespace-pre-wrap break-words rounded-lg px-2.5 py-1 text-caption shadow-surface";
export function MirrorAgentRun({
  run,
  placement,
}: {
  readonly run: MirrorAgentRunRef;
  readonly placement: "overlay" | "sidebar";
}) {
  const sidebar = placement === "sidebar";
  const agentBubbleClass = `${bubbleClass} ${sidebar ? "bg-muted text-foreground" : "bg-black/85 text-white"}`;
  const { t } = useT("agents");
  const { t: mirrorT } = useT("runtimes");
  const replyQuery = useQuery({
    ...chatMessagesOptions(run.sessionId),
    select: (messages) => messages.find(
      (message) => message.role === "assistant" && message.task_id === run.taskId,
    ),
  });
  const reply = replyQuery.data;
  const pending = useQuery({
    ...pendingChatTaskOptions(run.sessionId),
    enabled: !reply,
    refetchInterval: (query) => query.state.data?.task_id ? 2_000 : false,
  });
  const live = !reply && pending.data?.task_id === run.taskId;
  const transcript = useQuery({
    ...taskMessagesOptions(run.taskId),
    refetchOnMount: "always",
    refetchInterval: live ? 2_000 : false,
  });
  const { refetch: refreshReply } = replyQuery;
  const { refetch: refreshTranscript } = transcript;
  const pendingTaskId = pending.data?.task_id;
  const statusKnown = pending.isSuccess;
  // A floating window can miss completion events, so backfill after settlement.
  useEffect(() => {
    if (statusKnown && !pendingTaskId && !reply) {
      void refreshReply({ cancelRefetch: false });
    }
    if (reply || (statusKnown && !pendingTaskId)) {
      void refreshTranscript({ cancelRefetch: false });
    }
  }, [reply, statusKnown, pendingTaskId, refreshReply, refreshTranscript]);

  const replyText = reply?.content ? redactSecrets(reply.content) : "";
  const steps = useMemo(
    () => buildTimeline(transcript.data ?? []).filter((step) =>
      step.type !== "thinking" &&
      (step.type === "tool_use" || !!(step.content || step.output)) &&
      (step.type !== "text" || step.content?.trim() !== replyText.trim()),
    ),
    [replyText, transcript.data],
  );
  const error = replyQuery.isError || transcript.isError || (!reply && pending.isError);

  return (
    <section aria-label={t(($) => $.transcript.dialog_title)} className="flex w-full flex-col items-start gap-1">
      <p className={`${bubbleClass} self-end font-medium ${sidebar ? "bg-accent text-accent-foreground" : "bg-card text-card-foreground"}`}>{run.message}</p>
      {!reply && !error && (
        <p className={agentBubbleClass}>
          {live ? t(($) => $.transcript.status_running) : transcript.isPending || pending.isPending
            ? t(($) => $.transcript.waiting_events)
            : t(($) => $.transcript.no_data)}
        </p>
      )}
      {error && (
        <Button size="xs" variant="outline" className="bg-card" onClick={() => {
          void refreshReply();
          void refreshTranscript();
          if (!reply) void pending.refetch();
        }}>
          {mirrorT(($) => $.vscreen.retry)}
        </Button>
      )}
      {steps.length > 0 && (
        <ol className="flex max-w-full flex-col items-start gap-1">
          {steps.map((step) => (
            <li key={step.seq} className={agentBubbleClass}>
              {step.type === "tool_use" ? step.tool : step.content || step.output}
            </li>
          ))}
        </ol>
      )}
      {reply && (
        <p className={agentBubbleClass}>
          <span className={reply.failure_reason ? `font-medium ${sidebar ? "text-destructive" : "text-destructive bg-background rounded-sm px-1"}` : "font-medium"}>
            {reply.failure_reason ? t(($) => $.transcript.status_failed) : t(($) => $.transcript.status_completed)}
          </span>
          {replyText && <span className="block">{replyText}</span>}
        </p>
      )}
    </section>
  );
}
