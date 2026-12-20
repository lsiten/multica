// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_REMOTE_AUDIO_BYTES } from "@multica/core/voice/contracts";
import { api } from "./api";

vi.hoisted(() => {
  process.env.EXPO_PUBLIC_API_URL = "https://api.example.test";
});
vi.mock("@/data/workspace-store", () => ({
  getCurrentSlug: () => "other",
  getCurrentWorkspaceId: () => "other-workspace",
}));

const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
const signal = new AbortController().signal;
const reply = (data: unknown, status = 200) =>
  fetchMock.mockResolvedValueOnce(Response.json(data, { status }));
const request = () => {
  const [path, init] = fetchMock.mock.calls.at(-1)!;
  return { path, init, body: init?.body ? JSON.parse(String(init.body)) : undefined };
};
const meeting = {
  id: "meeting",
  workspace_id: "ws",
  creator_id: "owner",
  status: "ready",
  source_type: "workspace",
  language: "auto",
  timezone: "UTC",
  topic: "team",
  title: "minutes",
  created_at: "2026-11-01T00:00:00Z",
  started_at: "2026-11-01T00:00:00Z",
  updated_at: "2026-11-01T01:00:00Z",
  audio_retention: "discard",
  decisions: [],
  action_items: [],
  classification: {},
};
const target = {
  workspaceId: "ws",
  agentId: "agent",
  runtimeId: "chosen",
  followAgent: true,
  language: "auto" as const,
};

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("native fork request contracts", () => {
  it("sends only an exact request revision and checks the saved reply and continuation", async () => {
    const id = "90961cac-bda7-4f05-8ede-92dc871cef61";
    const target = { channel: "comment" as const, workspaceId: id, scopeId: "issue" };
    const row = {
      id,
      workspace_id: id,
      source_task_id: id,
      agent_id: id,
      recipient_id: id,
      issue_id: "issue",
      revision: 3,
      status: "pending",
      can_respond: true,
      expires_at: "2099-02-03T00:00:00Z",
      payload: {
        key: "key",
        kind: "input",
        title: "Name",
        input_label: "Name",
        action_label: "Respond",
        next: "Proceed",
        response_mode: "chat_or_card",
      },
    };
    reply([row]);
    expect(await api.listHumanRequests(target)).toHaveLength(1);
    expect(request().path).toContain("issue_id=issue");
    const receipt = {
      task_id: "task",
      reply: { channel: "comment", text: "Name", reply_id: "reply" },
      request: {
        ...row,
        status: "answered",
        response_task_id: "task",
        response: { revision: 3, decision: "input", answer: "Name" },
      },
    };
    reply(receipt);
    await expect(api.replyHumanRequest(target, id, 3, "Name")).resolves.toMatchObject({
      id,
      status: "answered",
    });
    expect(request().body).toEqual({ revision: 3, text: "Name", channel: "comment", scope_id: "issue" });
    for (const invalid of [
      { ...receipt, task_id: "other" },
      { ...receipt, reply: null },
      { ...receipt, request: { ...receipt.request, revision: 4 } },
      { ...receipt, reply: { ...receipt.reply, channel: "chat" } },
    ]) {
      reply(invalid);
      await expect(api.replyHumanRequest(target, id, 3, "Name")).rejects.toThrow();
    }
  });

  it("keeps standard and autonomous chat policies explicit and only steers standard turns", async () => {
    const accepted = { message_id: "message", task_id: "task", created_at: "now" };
    reply(accepted);
    await api.sendChatMessage("chat", "plain", { workspaceId: "ws", autonomyPolicy: null });
    expect(request().body).toMatchObject({ steer: true, autonomy_policy: null });
    const policy = { mode: "autonomous" as const, max_duration_seconds: 30, max_token_count: 500 };
    reply(accepted);
    await api.sendChatMessage("chat", "work", { workspaceId: "ws", autonomyPolicy: policy });
    expect(request().body).toMatchObject({ steer: false, autonomy_policy: policy });
  });
  it("uses queued-only cancellation and never accepts another conversation's restore", async () => {
    reply({ id: "task", status: "cancelled", chat_session_id: "chat" });
    await api.cancelChatTask("ws", "chat", "task", "edit");
    expect(request().path).toContain("expected_status=queued&chat_session_id=chat&queue_action=edit");
    expect(request().init?.headers).toMatchObject({
      "X-Client-Capabilities": "chat-draft-restore-v1",
      "X-Workspace-ID": "ws",
    });
    reply({ restores: [{ id: "draft", chat_session_id: "other", content: "hidden" }] });
    await expect(api.listChatDraftRestores("ws", "chat")).rejects.toThrow();
    reply({ task_id: "other" });
    await expect(api.prioritizeChatMessage("ws", "chat", "task")).rejects.toThrow();
  });

  it("loads the complete server projection, without trusting the current workspace slug", async () => {
    const scope = {
      project_ids: ["p"],
      squads: [{ id: "group", project_ids: ["p"] }],
      requires_project: true,
    };
    reply(scope);
    expect(await api.chatExecutionScope("ws", "agent", signal)).toEqual(scope);
    expect(request().path).toBe("https://api.example.test/api/agents/agent/chat-execution-scope");
    expect(request().init?.headers).toMatchObject({ "X-Workspace-ID": "ws", "X-Workspace-Slug": "" });
    reply({ project_ids: [], squads: null });
    await expect(api.chatExecutionScope("ws", "agent", signal)).rejects.toThrow();
  });

  it("cannot turn a malformed or mismatched scope receipt into a successful edit", async () => {
    reply({ agent_ids: [], squad_ids: ["wrong"] });
    await expect(
      api.projectBindings("ws", "project", signal, {
        base: { agent_ids: ["old"], squad_ids: [] },
        value: { agent_ids: [], squad_ids: ["selected"] },
      }),
    ).rejects.toThrow();
    expect(request().init?.method).toBe("PUT");
    expect(request().body).toEqual({
      agent_ids: [],
      squad_ids: ["selected"],
      expected: { agent_ids: ["old"], squad_ids: [] },
    });
    reply({ squad_id: "other", revision: 5, members: [], relations: [] });
    await expect(
      api.squadGraph("ws", "squad", signal, { expected_revision: 4, relations: [] }),
    ).rejects.toThrow();
    reply({ squad_id: "squad", revision: 6, members: [], relations: [] });
    await expect(api.squadGraph("ws", "squad", signal, 4)).rejects.toThrow();
  });

  it("checks the project and binds subsequent evidence pages to their snapshot", async () => {
    reply({ project_id: "other", nodes: [], edges: [] });
    await expect(api.projectGraph("ws", "project", { activity: "active" }, signal)).rejects.toThrow();
    reply({ project_id: "project", evidence: [], issues: [] });
    await api.projectEvidence(
      "ws",
      "project",
      { task_query: "design notes", cursor: "cursor", snapshot_at: "now" },
      signal,
    );
    const params = new URL(request().path).searchParams;
    expect(params.get("cursor_mode")).toBe("true");
    expect(params.get("snapshot_at")).toBe("now");
    expect(params.get("cursor")).toBe("cursor");
    expect(JSON.stringify(vi.mocked(console.log).mock.calls)).not.toMatch(/design|cursor/);
  });

  it("probes readiness without a clip and uploads only to the pinned host", async () => {
    reply({ phase: "future" });
    expect((await api.getRuntimeVoiceStatus("ws", "chosen", signal)).phase).toBe("unknown");
    expect(request().body).toBeUndefined();
    reply({ text: "  hello  " });
    expect(await api.transcribeVoice(target, "AQID", signal)).toBe("hello");
    expect(request().path).toBe(
      "https://api.example.test/api/runtimes/chosen/voice/transcribe?agent_id=agent&follow_agent=true",
    );
    expect(request().body).toEqual({ mime_type: "audio/mp4", audio_base64: "AQID" });
    expect(JSON.stringify(vi.mocked(console.log).mock.calls)).not.toMatch(/AQID|agent_id/);
    reply({ text: "bom dia" });
    await api.transcribeVoice({ ...target, language: "pt", followAgent: false }, "AQID", signal);
    expect(request().body.language).toBe("pt");
    expect(request().path).not.toContain("follow_agent");
  });

  it("rejects cancelled or oversized input locally and never retries a failed upload on a fallback", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(api.transcribeVoice(target, "AQID", controller.signal)).rejects.toThrow();
    await expect(
      api.transcribeVoice(target, "A".repeat(MAX_REMOTE_AUDIO_BYTES * 2), signal),
    ).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
    reply({ message: "private transcript" }, 403);
    await expect(api.transcribeVoice(target, "AQID", signal)).rejects.toMatchObject({ status: 403 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain("private transcript");
  });

  it("guards meeting identity and acknowledged state on reads and writes", async () => {
    reply({ ...meeting, workspace_id: "other" });
    await expect(api.getMeeting("ws", meeting.id, signal)).rejects.toThrow();
    reply({ ...meeting, status: "recording", project_id: "other" });
    await expect(
      api.mutateMeeting("ws", { kind: "create", data: { project_id: "chosen" } }),
    ).rejects.toThrow();
    reply({ ...meeting, status: "recording" });
    await expect(api.mutateMeeting("ws", { kind: "finish", id: meeting.id })).rejects.toThrow();
    reply(meeting);
    await expect(
      api.mutateMeeting("ws", { kind: "archive", id: meeting.id, data: { archived: true } }),
    ).rejects.toThrow();
    reply({ id: "segment", sequence: 2, start_ms: 0, end_ms: 1000, text: "hi", is_final: true });
    await expect(
      api.appendMeetingSegment(
        "ws",
        "meeting",
        { sequence: 1, start_ms: 0, end_ms: 1000, text: "hi", is_final: true },
        signal,
      ),
    ).rejects.toThrow();
  });

  it("does not treat another clip at the same sequence as a saved partial-transcript marker", async () => {
    const posted = { sequence: 4, text: " Audio missing ", is_final: true, start_ms: 300, end_ms: 300 };
    const saved = { ...posted, id: "marker", text: "Audio missing" };
    for (const change of [{ text: "Other" }, { end_ms: 500 }, { is_final: false }, { speaker_label: "Other" }]) {
      reply({ ...saved, ...change });
      await expect(api.appendMeetingSegment("ws", "meeting", posted, signal)).rejects.toThrow();
    }
    reply(saved);
    await expect(api.appendMeetingSegment("ws", "meeting", posted, signal)).resolves.toMatchObject(saved);
  });

  it("treats an unknown meeting state as read-only and sends an edit's original version", async () => {
    reply({ ...meeting, status: "future" });
    expect((await api.getMeeting("ws", meeting.id, signal)).status).toBe("unknown");
    const data = { title: "draft", expected_updated_at: meeting.updated_at };
    reply({ ...meeting, title: "draft" });
    await api.mutateMeeting("ws", { kind: "update", id: meeting.id, data });
    expect(request().body).toEqual(data);
    expect(request().init?.method).toBe("PATCH");
  });

  it("does not accept foreign or unrelated management and review results", async () => {
    reply({ workspace_id: "other", config: { enabled: false } });
    await expect(api.jevConfig("ws", signal)).rejects.toThrow();
    reply({ items: [{ workspace_id: "other" }] });
    await expect(api.jevDecisions("ws", {}, signal)).rejects.toThrow();
    reply({ issue_id: "other", lifecycle_status: "confirmed" });
    await expect(api.requirement("ws", "issue", signal)).rejects.toThrow();
    reply({ owner_id: "other", content: "private body" });
    await expect(api.issueContentVersion("ws", "issue", 4, signal)).rejects.toThrow();
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain("private body");
  });

  it("refuses an unconfirmed progress action and a malformed assignment", async () => {
    reply({ issue_id: "c1ed0657-fff2-4819-8a14-ab013ccb93bc", status: "accepted", task_id: null });
    await expect(
      api.progressAction("ws", "issue", { kind: "review", issue_revision: 5, run_id: "task", key: "key" }),
    ).rejects.toThrow();
    expect(request().body.issue_revision).toBe(5);
    reply({});
    await expect(api.createIssue({ kind: "requirement", title: "review" })).rejects.toThrow();
  });

  it("never accepts a replacement account's approval card", async () => {
    reply({ payload: { kind: "confirmation", title: "sensitive" } });
    await expect(api.getHumanRequest("old", { workspaceId: "ws", signal })).rejects.toThrow();
    expect(request().init?.headers).toMatchObject({ "X-Workspace-ID": "ws" });
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain("sensitive");
  });
});

describe("issue editing receipts", () => {
  it("binds field baselines to the original workspace and rejects unrelated updates", async () => {
    const patch = { title: "Edited", title_base: "Original" };
    reply({ id: "issue", workspace_id: "other", title: "Edited" });
    await expect(api.updateIssue("issue", patch, "ws")).rejects.toThrow();
    expect(request().body).toEqual(patch);
    expect(request().init?.headers).toMatchObject({ "X-Workspace-ID": "ws", "X-Workspace-Slug": "" });
    reply({ code: "revision_conflict", error: "changed" }, 409);
    await expect(api.updateIssue("issue", patch, "ws")).rejects.toMatchObject({
      status: 409,
      body: { code: "revision_conflict" },
    });
  });
});

describe("native chat groups", () => {
  const input = {
    agent_id: "lead",
    project_id: "project",
    squad_id: "squad",
    participants: [{ member_type: "agent" as const, member_id: "participant" }],
  };
  const session = { id: "group", workspace_id: "ws", kind: "group", status: "active", ...input };
  it("requires the created group to match the lead, project, squad and workspace", async () => {
    reply(session, 201);
    expect(await api.createGroupChat("ws", input)).toMatchObject({ id: session.id });
    expect(request().path).toBe("https://api.example.test/api/chat/sessions/groups");
    expect(request().body).toEqual(input);
    expect(request().init?.headers).toMatchObject({ "X-Workspace-ID": "ws", "X-Workspace-Slug": "" });
    for (const change of [
      { workspace_id: "other" },
      { kind: "direct" },
      { squad_id: null },
      { project_id: "wrong" },
      { agent_id: "wrong" },
      { is_project_default: true },
      { id: "" },
    ]) {
      reply({ ...session, ...change });
      await expect(api.createGroupChat("ws", input)).rejects.toThrow();
    }
  });
  it("does not infer success from missing or mismatched participants", async () => {
    reply({});
    await expect(api.listChatGroupParticipants("ws", "group", signal)).rejects.toThrow();
    reply({ participants: input.participants });
    expect(await api.listChatGroupParticipants("ws", "group", signal)).toMatchObject(input.participants);
    reply({ member_type: "member", member_id: "participant" });
    await expect(api.updateChatGroupAgent("ws", "group", "participant", "add")).rejects.toThrow();
    reply({ member_type: "agent", member_id: "participant" });
    await api.updateChatGroupAgent("ws", "group", "participant", "add");
    expect(request().body).toEqual(input.participants[0]);
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await api.updateChatGroupAgent("ws", "group", "participant", "remove");
    expect(request().path).toMatch(/\/participants\/agent\/participant$/);
    expect(request().init?.method).toBe("DELETE");
  });
  it("checks rename, archive and pin receipts before updating the conversation", async () => {
    reply({ ...session, title: "new" });
    await api.updateChatSession("ws", "group", { title: "new" });
    expect(request().body).toEqual({ title: "new" });
    reply({ ...session, status: "archived" });
    await api.updateChatSession("ws", "group", { archived: true });
    expect(request().path).toMatch(/\/group\/archive$/);
    reply({ ...session, pinned: true });
    await api.updateChatSession("ws", "group", { pinned: true });
    expect(request().path).toMatch(/\/group\/pin$/);
    for (const update of [{ title: "new" }, { pinned: true }, { archived: true }]) {
      reply(session);
      await expect(api.updateChatSession("ws", "group", update)).rejects.toThrow();
    }
  });
  it("filters foreign sessions and sends group messages with the execution context", async () => {
    reply([session, { ...session, id: "outside", workspace_id: "other" }]);
    const sessions = await api.listChatSessions({ workspaceId: "ws", signal });
    expect(sessions.map((row) => row.id)).toEqual(["group"]);
    expect(new URL(request().path).searchParams.get("status")).toBe("all");
    const expectedContext = {
      agent_id: "lead",
      project_id: "project",
      squad_id: "squad",
      runtime_id: "runtime",
    };
    reply({ message_id: "m", task_id: "run" });
    await api.sendChatMessage("group", "Review", { workspaceId: "ws", expectedContext });
    expect(request().body.expected_context).toEqual(expectedContext);
  });
});

describe("chat retry and provenance", () => {
  it("requires an ordered user input batch and scopes reads to the requesting workspace", async () => {
    const message = { chat_session_id: "chat", role: "user", task_id: "input", created_at: "now" };
    reply([{ ...message, id: "first", content: "Prepare" }, { ...message, id: "second", content: "Keep private" }]);
    const rows = await api.getChatRetryInput("ws", "chat", "child");
    expect(rows.map((row) => row.id)).toEqual(["first", "second"]);
    expect(request().path).toMatch(/\/api\/chat\/sessions\/chat\/tasks\/child\/input$/);
    expect(request().init?.headers).toMatchObject({ "X-Workspace-ID": "ws" });
    reply([{ ...message, id:"first", content:"Prepare" }, { id:"missing" }]);
    await expect(api.getChatRetryInput("ws", "chat", "child")).rejects.toThrow();
  });

  it("rechecks quoted messages and fails closed on malformed or mismatched identities", async () => {
    const ref = { id: "r", label: "Quote", content: "Text", messageSource: {
      workspaceId: "ws", sessionId: "s", messageId: "m", createdAt: "then", role: "assistant" as const,
      attachmentIds: ["file"],
    } };
    const original = { workspace_id: "ws", chat_session_id: "s", message_id: "m", role: "assistant",
      created_at: "then", attachment_ids: ["file"] };
    expect(await api.validateRecoveredQuote("other", ref, signal)).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    reply(original);
    expect(await api.validateRecoveredQuote("ws", ref, signal)).toBe(true);
    expect(request().path).toMatch(/\/api\/chat\/sessions\/s\/messages\/m\/source$/);
    reply({ ...original, attachment_ids: [] });
    expect(await api.validateRecoveredQuote("ws", ref, signal)).toBe(false);
    reply({ workspace_id: "ws" });
    expect(await api.validateRecoveredQuote("ws", ref, signal)).toBe(false);
  });
});
