// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import type { ChatSession, Meeting } from "../types";
import { meetingDraft, meetingEditable, meetingPatch } from "./edit";
import { meetingTarget, sendMeeting, type MeetingDelivery } from "./send";

const meeting: Meeting = {
  id: "minutes",
  workspace_id: "ws",
  creator_id: "owner",
  status: "ready",
  source_type: "chat",
  language: "auto",
  title: "A/B",
  timezone: "UTC",
  started_at: "2026-10-01T00:00:00Z",
  created_at: "2026-10-01T00:00:00Z",
  updated_at: "2026-10-01T00:00:01Z",
  audio_retention: "discard",
  topic: "discussion",
  decisions: ["first\nsecond"],
  action_items: ["next"],
  classification: {},
  summary: "Notes\n## Heading",
  transcript: "Original speech",
  project_id: "one",
};
const session = {
  id: "chat",
  workspace_id: "ws",
  agent_id: "agent",
  project_id: "one",
  squad_id: "group",
} as ChatSession;
const scope = {
  requires_project: true,
  project_ids: ["one", "two"],
  squads: [
    { id: "group", project_ids: ["one"] },
    { id: "other", project_ids: ["two"] },
  ],
};

function delivery() {
  return {
    current: vi.fn(() => true),
    scope: vi.fn(async () => scope),
    squadId: "group",
    markdown: vi.fn(async () => ({
      id: meeting.id,
      workspace_id: meeting.workspace_id,
      project_id: "one",
      updated_at: meeting.updated_at,
      status: "ready" as const,
      markdown: "# server export",
    })),
    create: vi.fn(async (_group: string | null) => session),
    upload: vi.fn(async () => "attachment"),
    send: vi.fn(async () => ({ message_id: "sent", task_id: "task", attachment_ids: ["attachment"] })),
  } satisfies MeetingDelivery;
}

describe("meeting delivery", () => {
  it("keeps the selected project, squad, agent and runtime through the attachment and send", async () => {
    const deps = delivery();
    await sendMeeting(meeting, "agent", "runtime", "  follow up ", deps);
    expect(deps.markdown.mock.invocationCallOrder[0]).toBeLessThan(deps.create.mock.invocationCallOrder[0]!);
    expect(deps.create).toHaveBeenCalledWith("group");
    expect(deps.upload).toHaveBeenCalledWith("chat", "A_B.md", "# server export");
    expect(deps.send).toHaveBeenCalledExactlyOnceWith("chat", "follow up", "attachment", {
      agent_id: "agent",
      project_id: "one",
      squad_id: "group",
      runtime_id: "runtime",
    });
  });

  it.each(["", "other", "missing"])(
    "refuses an ambiguous, excluded or stale squad (%s) before reading minutes",
    async (squadId) => {
      const deps = delivery();
      await expect(sendMeeting(meeting, "agent", "runtime", "go", { ...deps, squadId })).rejects.toThrow(
        "project_unavailable",
      );
      expect(deps.markdown).not.toHaveBeenCalled();
      expect(deps.create).not.toHaveBeenCalled();
    },
  );

  it("infers a single valid squad but never reinterprets an unbound meeting", () => {
    expect(meetingTarget({ ...scope, squads: scope.squads.slice(0, 1) }, "one")).toEqual({
      allowed: true,
      squadId: "group",
    });
    expect(meetingTarget(scope, undefined, "group").allowed).toBe(false);
    expect(meetingTarget({ project_ids: [], requires_project: false, squads: [] })).toEqual({
      allowed: true,
      squadId: null,
    });
    expect(meetingTarget(undefined, "one").allowed).toBe(false);
  });

  it.each([
    { project_id: "two" },
    { updated_at: "another-version" },
    { workspace_id: "foreign" },
    { id: "other" },
  ])("rejects changed exports before creating a chat (%j)", async (change) => {
    const deps = delivery();
    const baseline = await deps.markdown();
    deps.markdown.mockResolvedValue({ ...baseline, ...change });
    await expect(sendMeeting(meeting, "agent", "runtime", "go", deps)).rejects.toThrow("meeting_changed");
    expect(deps.create).not.toHaveBeenCalled();
    expect(deps.upload).not.toHaveBeenCalled();
    expect(deps.send).not.toHaveBeenCalled();
  });

  it("does not upload to a response that belongs to another project or squad", async () => {
    const deps = delivery();
    deps.create.mockResolvedValue({ ...session, squad_id: null });
    await expect(sendMeeting(meeting, "agent", "runtime", "go", deps)).rejects.toThrow("context_changed");
    expect(deps.upload).not.toHaveBeenCalled();
  });

  it("stops before sending if the account changes during upload", async () => {
    const deps = delivery();
    deps.upload.mockImplementation(async () => {
      deps.current.mockReturnValue(false);
      return "attachment";
    });
    await expect(sendMeeting(meeting, "agent", "runtime", "go", deps)).rejects.toThrow("context_changed");
    expect(deps.send).not.toHaveBeenCalled();
  });

  it.each([[], ["another"]].map((ids) => ({ ids })))(
    "does not confirm a message without the actual minutes attachment ($ids)",
    async ({ ids }) => {
      const deps = delivery();
      deps.send.mockResolvedValue({ message_id: "sent", task_id: "task", attachment_ids: ids });
      await expect(sendMeeting(meeting, "agent", "runtime", "go", deps)).rejects.toThrow("delivery_unconfirmed");
      expect(deps.send).toHaveBeenCalledTimes(1);
    },
  );

  it("never resends an unconfirmed delivery", async () => {
    const deps = delivery();
    deps.send.mockRejectedValue(new Error("connection closed"));
    await expect(sendMeeting(meeting, "agent", "runtime", "go", deps)).rejects.toThrow("connection closed");
    expect(deps.send).toHaveBeenCalledTimes(1);
    expect(deps.create).toHaveBeenCalledTimes(1);
  });
});

describe("structured meeting edits", () => {
  it("preserves headings, multiline decisions and the transcript when only the title changes", () => {
    const draft = { ...meetingDraft(meeting), heading: "Renamed" };
    expect(meetingPatch(meeting, draft, "one", meeting.updated_at)).toEqual({
      title: "Renamed",
      expected_updated_at: meeting.updated_at,
    });
    expect(meetingPatch(meeting, { ...draft, action_items: "a\r\n b\n" }, "", meeting.updated_at)).toMatchObject({
      action_items: ["a", "b"],
      project_id: "",
    });
    expect(() => meetingPatch(meeting, draft, "one", "old")).toThrow("changed");
  });

  it("shows saved fragments while live, and leaves unrecognized states read-only", () => {
    const item: Meeting = {
      ...meeting,
      status: "recording",
      transcript: "",
      segments: [
        {
          id: "s",
          sequence: 1,
          speaker_label: "",
          text: "Partial",
          start_ms: 100,
          end_ms: 300,
          is_final: true,
        },
      ],
    };
    expect(meetingDraft(item).transcript).toBe("Partial");
    expect(meetingEditable(item)).toBe(false);
    expect(meetingEditable({ ...meeting, status: "unknown" })).toBe(false);
  });
});
