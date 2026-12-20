import { File, Paths } from "expo-file-system";
import { sendMeeting } from "@multica/core/meetings/send";
import type { Agent, Meeting } from "@multica/core/types";
import { api } from "./api";
import { currentSessionEpoch, sessionEpochChanged } from "./session-epoch";
import { useWorkspaceStore } from "./workspace-store";
import { createRequestId } from "@/lib/request-id";

async function temporaryMarkdown<T>(content: string, use: (uri: string) => Promise<T>) {
  const file = new File(Paths.cache, "meeting-" + createRequestId() + ".md");
  file.create();
  try {
    await file.write(content);
    return await use(file.uri);
  } finally {
    if (file.exists) file.delete();
  }
}

export async function shareMeeting(meeting: Meeting) {
  const epoch = currentSessionEpoch();
  const markdown = await api.meetingFile(meeting.workspace_id, meeting.id);
  const { shareAsync } = await import("expo-sharing");
  await temporaryMarkdown(markdown, async (uri) => {
    if (
      sessionEpochChanged(epoch) ||
      useWorkspaceStore.getState().currentWorkspaceId !== meeting.workspace_id
    )
      return;
    await shareAsync(uri, { mimeType: "text/markdown", dialogTitle: meeting.title });
  });
}

export function deliverMeeting(
  meeting: Meeting,
  agent: Agent,
  instruction: string,
  squadId?: string | null,
) {
  const ws = meeting.workspace_id;
  const epoch = currentSessionEpoch();
  const current = () =>
    !sessionEpochChanged(epoch) && useWorkspaceStore.getState().currentWorkspaceId === ws;
  return sendMeeting(meeting, agent.id, agent.runtime_id, instruction, {
    current,
    scope: () => api.chatExecutionScope(ws, agent.id, new AbortController().signal),
    markdown: () => api.exportMeetingForDelivery(meeting),
    squadId,
    create: (selected) =>
      api.createChatSession(
        {
          squad_id: selected,
          agent_id: agent.id,
          title: meeting.title || undefined,
          project_id: meeting.project_id ?? null,
        },
        ws,
      ),
    upload: (sessionId, name, markdown) =>
      temporaryMarkdown(markdown, async (uri) => {
        if (!current()) throw new Error("meeting_context_changed");
        const file = await api.uploadFile(
          { uri, name, type: "text/markdown" },
          { chatSessionId: sessionId, workspaceId: ws },
        );
        return file.id;
      }),
    send: (sessionId, text, attachmentId, expectedContext) =>
      api.sendChatMessage(sessionId, text, {
        attachmentIds: [attachmentId],
        workspaceId: ws,
        expectedContext,
      }),
  });
}
