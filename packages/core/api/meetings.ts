import { z } from "zod";
import type { AppendMeetingSegmentRequest } from "../types/meeting";

const MeetingStatusSchema = z.enum([
  "recording",
  "paused",
  "finalizing",
  "organizing",
  "ready",
  "failed",
  "cancelled",
  "unknown",
]);

const MeetingSourceTypeSchema = z.enum(["workspace", "chat", "group"]);

export const MeetingSegmentSchema = z.object({
  id: z.string().min(1),
  sequence: z.number().int().nonnegative(),
  start_ms: z.number().int().nonnegative(),
  end_ms: z.number().int().nonnegative(),
  speaker_label: z.string().default(""),
  text: z.string(),
  is_final: z.boolean().default(true),
  confidence: z.number().min(0).max(1).optional(),
});

export const MeetingSchema = z.object({
  id: z.string().min(1),
  workspace_id: z.string().min(1),
  creator_id: z.string().min(1),
  source_type: MeetingSourceTypeSchema.catch("workspace"),
  source_chat_session_id: z.string().min(1).optional(),
  source_agent_id: z.string().min(1).optional(),
  runtime_id: z.string().min(1).optional(),
  status: MeetingStatusSchema.catch("unknown"),
  language: z.string().default("zh"),
  title: z.string().default(""),
  timezone: z.string().default("Asia/Shanghai"),
  started_at: z.string(),
  ended_at: z.string().optional(),
  audio_retention: z.enum(["discard", "retain"]).catch("discard"),
  project_id: z.string().min(1).optional(),
  topic: z.string().default(""),
  transcript: z.string().optional(),
  summary: z.string().optional(),
  decisions: z.array(z.string()).default([]),
  action_items: z.array(z.string()).default([]),
  classification: z.record(z.string(), z.unknown()).default({}),
  failure_reason: z.string().optional(),
  archived_at: z.string().optional(),
  created_at: z.string(),
  updated_at: z.string(),
  segments: z.array(MeetingSegmentSchema).optional(),
});

export const MeetingListSchema = z.array(MeetingSchema);
export type Meeting = z.infer<typeof MeetingSchema>;
export type MeetingSegment = z.infer<typeof MeetingSegmentSchema>;

export const MeetingExportSchema = z.object({
  id: z.string().min(1),
  workspace_id: z.string().min(1),
  project_id: z.string(),
  updated_at: z.string().min(1),
  status: z.literal("ready"),
  markdown: z.string().min(1),
});
export type MeetingExport = z.infer<typeof MeetingExportSchema>;

export function meetingExportPath(meeting: { id: string; updated_at: string; project_id?: string }) {
  const query = new URLSearchParams({
    expected_project_id: meeting.project_id ?? "",
    expected_updated_at: meeting.updated_at,
  });
  return `/api/meetings/${encodeURIComponent(meeting.id)}/file?${query}`;
}

export function confirmsMeetingSegment(
  segment: MeetingSegment | null,
  sent: AppendMeetingSegmentRequest,
): segment is MeetingSegment {
  return (
    !!segment &&
    segment.sequence === sent.sequence &&
    segment.start_ms === sent.start_ms &&
    segment.end_ms === sent.end_ms &&
    segment.text === sent.text.trim() &&
    segment.speaker_label === (sent.speaker_label ?? "").trim() &&
    segment.is_final === sent.is_final
  );
}
