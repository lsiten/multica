import { z } from "zod";
import type { ChatParticipant, ChatSession } from "../types/chat";

export type ChatGroupInput = {
  agent_id: string;
  title?: string;
  project_id?: string | null;
  squad_id?: string | null;
  participants?: { member_type: "member" | "agent"; member_id: string }[];
};

export function groupParticipantPrefix(workspaceId: string) {
  return ["chat-group-participants", workspaceId] as const;
}

export function groupParticipantKey(workspaceId: string, sessionId: string) {
  return [...groupParticipantPrefix(workspaceId), sessionId] as const;
}

export function confirmsGroup(
  session: ChatSession | null,
  input: ChatGroupInput,
  workspaceId?: string,
): session is ChatSession {
  return (
    !!session?.id &&
    session.kind === "group" &&
    !session.is_project_default &&
    session.status === "active" &&
    (!workspaceId || session.workspace_id === workspaceId) &&
    session.agent_id === input.agent_id &&
    (session.project_id ?? null) === (input.project_id ?? null) &&
    (session.squad_id ?? null) === (input.squad_id ?? null)
  );
}

export function sameChatParticipant(
  a: Pick<ChatParticipant, "member_type" | "member_id">,
  b: Pick<ChatParticipant, "member_type" | "member_id">,
) {
  return a.member_type === b.member_type && a.member_id === b.member_id;
}

export const ChatParticipantSchema = z
  .object({
    member_type: z.string().min(1),
    member_id: z.string().min(1),
    joined_at: z.string().default(""),
  })
  .loose();
export const ChatParticipantsResponseSchema = z
  .object({
    participants: z.array(ChatParticipantSchema),
  })
  .loose();
