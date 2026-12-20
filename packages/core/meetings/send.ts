import type { MeetingExport } from "../api/meetings";
import type { ChatSession, Meeting, SendChatMessageResponse } from "../types";
import type { ChatExecutionScope, ChatSendContext } from "../chat/execution-scope";

export function isMeetingExportConflict(error: unknown) {
  return (
    (error instanceof Error && error.message === "meeting_changed") ||
    (!!error &&
      typeof error === "object" &&
      "status" in error &&
      error.status === 409 &&
      "body" in error &&
      !!error.body &&
      typeof error.body === "object" &&
      "resource_type" in error.body &&
      error.body.resource_type === "meeting")
  );
}

export interface MeetingDelivery {
  scope: () => Promise<ChatExecutionScope>;
  markdown: () => Promise<MeetingExport>;
  create: (squadId: string | null) => Promise<ChatSession>;
  squadId?: string | null;
  upload: (sessionId: string, filename: string, markdown: string) => Promise<string>;
  send: (
    sessionId: string,
    text: string,
    attachmentId: string,
    context: ChatSendContext,
  ) => Promise<Pick<SendChatMessageResponse, "message_id" | "task_id" | "attachment_ids">>;
  current: () => boolean;
}

export function meetingTarget(scope: ChatExecutionScope | undefined, projectId?: string, choice?: string | null) {
  if (!scope) return { allowed: false, squadId: null };
  const squadId = choice || (scope.squads.length === 1 ? scope.squads[0]!.id : null);
  const squad = scope.squads.find((item) => item.id === squadId);
  if ((squadId && !squad) || (!squad && scope.squads.length)) return { allowed: false, squadId };
  const allowed = projectId
    ? scope.project_ids.includes(projectId) && (!squad?.project_ids || squad.project_ids.includes(projectId))
    : !scope.requires_project && !squad?.project_ids;
  return { allowed, squadId };
}

/** Read the authorized export before creating a conversation. Never retry a delivery implicitly. */
export async function sendMeeting(
  meeting: Meeting,
  agentId: string,
  runtimeId: string | null | undefined,
  instruction: string,
  delivery: MeetingDelivery,
) {
  const check = () => {
    if (!delivery.current()) throw new Error("meeting_context_changed");
  };
  check();
  if (!agentId || meeting.status !== "ready" || !instruction.trim()) throw new Error("meeting_not_ready");
  const scope = await delivery.scope();
  const target = meetingTarget(scope, meeting.project_id, delivery.squadId);
  if (!target.allowed) {
    throw new Error("meeting_project_unavailable");
  }
  check();
  const exported = await delivery.markdown();
  if (
    exported.id !== meeting.id ||
    exported.workspace_id !== meeting.workspace_id ||
    exported.project_id !== (meeting.project_id ?? "") ||
    !meeting.updated_at ||
    exported.updated_at !== meeting.updated_at ||
    exported.status !== "ready"
  )
    throw new Error("meeting_changed");
  const { markdown } = exported;
  check();
  if (!markdown.trim()) throw new Error("meeting_export_unavailable");
  const session = await delivery.create(target.squadId);
  check();
  if (
    !session.id ||
    session.agent_id !== agentId ||
    session.workspace_id !== meeting.workspace_id ||
    (session.squad_id ?? null) !== target.squadId ||
    (session.project_id ?? null) !== (meeting.project_id ?? null)
  )
    throw new Error("meeting_context_changed");
  const name = meeting.title.replace(/[\\/:*?"<>|]/g, "_").slice(0, 80) || "meeting-record";
  const attachment = await delivery.upload(session.id, name + ".md", markdown);
  check();
  if (!attachment) throw new Error("meeting_attachment_unavailable");
  const receipt = await delivery.send(session.id, instruction.trim(), attachment, {
    agent_id: agentId,
    project_id: session.project_id ?? null,
    squad_id: session.squad_id ?? null,
    runtime_id: runtimeId,
  });
  check();
  if (!receipt.message_id || !receipt.task_id || !receipt.attachment_ids?.includes(attachment)) {
    throw new Error("meeting_delivery_unconfirmed");
  }
  return session;
}
