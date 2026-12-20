import { useAuthStore } from "../auth";
import { chatKeys } from "../chat/queries";
import { getCurrentWsId } from "../platform/workspace-storage";
import { sendMeeting } from "./send";
import { meetingKeys } from "./queries";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../api";
import type { AppendMeetingSegmentRequest, CreateMeetingRequest, Meeting, UpdateMeetingRequest } from "../types";

export function useCreateMeeting() {
  const client = useQueryClient();
  return useMutation({
    onSettled: (meeting, _error, variables) => {
      const id = variables.workspace ?? meeting?.workspace_id;
      if (id) void client.invalidateQueries({ queryKey: meetingKeys.all(id) });
    },
    mutationFn: ({ data, workspace }: { data?: CreateMeetingRequest; workspace?: string }) =>
      api.createMeeting(data, workspace ? { workspaceId: workspace } : undefined),
  });
}

export function useAppendMeetingSegment() {
  return useMutation({
    mutationFn: ({
      meetingId,
      data,
      workspace,
    }: {
      meetingId: string;
      data: AppendMeetingSegmentRequest;
      workspace?: string;
    }) => api.appendMeetingSegment(meetingId, data, workspace ? { workspaceId: workspace } : undefined),
  });
}

export function useFinishMeeting() {
  const client = useQueryClient();
  return useMutation({
    onSettled: (meeting, _error, variables) => {
      const id = variables.workspace ?? meeting?.workspace_id;
      if (id) void client.invalidateQueries({ queryKey: meetingKeys.all(id) });
    },
    mutationFn: ({ meetingId, workspace }: { meetingId: string; workspace?: string }) =>
      api.finishMeeting(meetingId, workspace ? { workspaceId: workspace } : undefined),
  });
}

export function useCancelMeeting() {
  const client = useQueryClient();
  return useMutation({
    onSettled: (meeting, _error, variables) => {
      const id = variables.workspace ?? meeting?.workspace_id;
      if (id) void client.invalidateQueries({ queryKey: meetingKeys.all(id) });
    },
    mutationFn: ({ meetingId, workspace }: { meetingId: string; workspace?: string }) =>
      api.cancelMeeting(meetingId, workspace ? { workspaceId: workspace } : undefined),
  });
}

export function useDownloadMeetingFile() {
  return useMutation({
    mutationFn: ({ meetingId, workspace }: { meetingId: string; workspace?: string }) =>
      api.getMeetingFile(meetingId, workspace ? { workspaceId: workspace } : undefined),
  });
}

export function useUpdateMeeting() {
  return useMutation({
    mutationFn: ({
      meetingId,
      data,
      workspace,
    }: {
      meetingId: string;
      data: UpdateMeetingRequest;
      workspace?: string;
    }) => api.updateMeeting(meetingId, data, workspace ? { workspaceId: workspace } : undefined),
  });
}

export function useArchiveMeeting() {
  return useMutation({
    mutationFn: ({
      meetingId,
      archived,
      workspace,
    }: {
      meetingId: string;
      archived: boolean;
      workspace?: string;
    }) => api.archiveMeeting(meetingId, archived, workspace ? { workspaceId: workspace } : undefined),
  });
}

export function useDeleteMeeting() {
  return useMutation({
    mutationFn: ({ meetingId, workspace }: { meetingId: string; workspace?: string }) =>
      api.deleteMeeting(meetingId, workspace ? { workspaceId: workspace } : undefined),
  });
}

export function useSendMeetingToAgent() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async ({
      meeting,
      agentId,
      runtimeId,
      instruction,
      squadId,
    }: {
      meeting: Meeting;
      agentId: string;
      runtimeId?: string | null;
      instruction: string;
      squadId?: string | null;
    }) => {
      const workspaceId = meeting.workspace_id;
      const workspace = { workspaceId };
      const user = useAuthStore.getState().user?.id;
      return sendMeeting(meeting, agentId, runtimeId, instruction, {
        current: () => !!user && user === useAuthStore.getState().user?.id && getCurrentWsId() === workspaceId,
        scope: () => api.getChatExecutionScope(workspaceId, agentId),
        markdown: () => api.exportMeetingForDelivery(meeting),
        squadId,
        create: (selected) =>
          api.createChatSession(
            {
              squad_id: selected,
              agent_id: agentId,
              title: meeting.title || undefined,
              project_id: meeting.project_id ?? null,
            },
            workspace,
          ),
        upload: async (sessionId, name, markdown) =>
          (
            await api.uploadFile(new File([markdown], name, { type: "text/markdown" }), {
              chatSessionId: sessionId,
              workspaceId,
            })
          ).id,
        send: (sessionId, text, attachmentId, expectedContext) =>
          api.sendChatMessage(sessionId, text, [attachmentId], { workspace, expectedContext }),
      });
    },
    onSettled: (_result, _error, { meeting }) => {
      void client.invalidateQueries({ queryKey: chatKeys.sessions(meeting.workspace_id) });
      void client.invalidateQueries({ queryKey: meetingKeys.all(meeting.workspace_id) });
    },
  });
}
