import type { Meeting, UpdateMeetingRequest } from "../types/meeting";

export const meetingFields = [
  "heading",
  "topic",
  "summary",
  "decisions",
  "action_items",
  "transcript",
] as const;
export type MeetingDraft = Record<(typeof meetingFields)[number], string>;

export function meetingDraft(meeting: Meeting): MeetingDraft {
  return {
    heading: meeting.title,
    topic: meeting.topic,
    summary: meeting.summary ?? "",
    decisions: meeting.decisions.join("\n"),
    action_items: meeting.action_items.join("\n"),
    transcript: meeting.transcript || meeting.segments?.map((item) => item.text).join("\n") || "",
  };
}

export function meetingEditable(meeting: Meeting) {
  return ["ready", "cancelled", "failed"].includes(meeting.status);
}

export function meetingPatch(
  meeting: Meeting,
  draft: MeetingDraft,
  projectId: string,
  version: string,
): UpdateMeetingRequest {
  if (!meetingEditable(meeting) || meeting.updated_at !== version) throw new Error("Meeting changed");
  const original = meetingDraft(meeting);
  const split = (text: string) =>
    text
      .split(/\r?\n/)
      .map((item) => item.trim())
      .filter(Boolean);
  return {
    expected_updated_at: version,
    ...(draft.heading !== original.heading ? { title: draft.heading.trim() } : {}),
    ...(draft.topic !== original.topic ? { topic: draft.topic.trim() } : {}),
    ...(projectId !== (meeting.project_id ?? "") ? { project_id: projectId } : {}),
    ...(draft.summary !== original.summary ? { summary: draft.summary } : {}),
    ...(draft.transcript !== original.transcript ? { transcript: draft.transcript } : {}),
    ...(draft.decisions !== original.decisions ? { decisions: split(draft.decisions) } : {}),
    ...(draft.action_items !== original.action_items ? { action_items: split(draft.action_items) } : {}),
  };
}
