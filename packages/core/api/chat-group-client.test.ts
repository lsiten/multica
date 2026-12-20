// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiClient } from "./client";

const call = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
const chat = new ApiClient("https://api.example.test");
const scope = { workspaceId: "workspace" };
const reply = (body: unknown) => call.mockResolvedValueOnce(Response.json(body));

beforeEach(() => {
  call.mockReset();
  vi.stubGlobal("fetch", call);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("workspace-bound group chat API", () => {
  it("checks the created group's execution scope", async () => {
    const input = { agent_id: "lead", project_id: "p", squad_id: "s" };
    const valid = { id: "chat", kind: "group", workspace_id: "workspace", status: "active", ...input };
    reply(valid);
    expect((await chat.createGroupChat(input, scope)).id).toBe("chat");
    for (const change of [
      { workspace_id: "foreign" },
      { project_id: "other" },
      { agent_id: "other" },
      { squad_id: null },
      { id: "" },
      { kind: "direct" },
    ]) {
      reply({ ...valid, ...change });
      await expect(chat.createGroupChat(input, scope)).rejects.toThrow("invalid_chat_group");
    }
  });
  it("never creates a synthetic participant on an invalid response", async () => {
    const participant = { member_type: "agent" as const, member_id: "helper" };
    for (const bad of [
      {},
      { member_id: "helper", member_type: "member" },
      { ...participant, member_id: "other" },
    ]) {
      reply(bad);
      await expect(chat.addChatGroupParticipant("chat", participant, scope)).rejects.toThrow(
        "invalid_chat_participant",
      );
    }
    reply({ participants: [participant] });
    expect(await chat.listChatGroupParticipants("chat", scope)).toMatchObject([participant]);
    reply({});
    await expect(chat.listChatGroupParticipants("chat", scope)).rejects.toThrow("invalid_chat_participants");
    call.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await chat.removeChatGroupParticipant("chat", participant, scope);
    for (const [, opts] of call.mock.calls)
      expect(opts?.headers).toMatchObject({ "X-Workspace-ID": "workspace", "X-Workspace-Slug": "" });
  });
});
