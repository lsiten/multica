// @vitest-environment node
import { describe, expect, it } from "vitest";
import { canJoinChatContext } from "./execution-scope";
import { groupParticipantKey, sameChatParticipant } from "./group";

describe("group participants", () => {
  const scope = {
    project_ids: ["p", "q"],
    requires_project: true,
    squads: [
      { id: "inherited", project_ids: null },
      { id: "explicit", project_ids: ["p"] },
      { id: "hidden", project_ids: [] },
    ],
  };
  it("requires both project access and the selected squad when checking an invitation", () => {
    expect(canJoinChatContext(scope, { projectId: "p", squadId: "explicit" })).toBe(true);
    expect(canJoinChatContext(scope, { projectId: "q", squadId: "inherited" })).toBe(true);
    expect(canJoinChatContext(scope, { projectId: "q", squadId: "explicit" })).toBe(false);
    expect(canJoinChatContext(scope, { projectId: "p", squadId: "hidden" })).toBe(false);
    expect(canJoinChatContext(scope, { projectId: "p", squadId: "removed" })).toBe(false);
    expect(canJoinChatContext(scope, { projectId: "other", squadId: "inherited" })).toBe(false);
    expect(canJoinChatContext(scope, { projectId: "other", squadId: null })).toBe(false);
  });
  it("does not share participant keys across workspaces or person types", () => {
    expect(groupParticipantKey("a", "chat")).not.toEqual(groupParticipantKey("b", "chat"));
    expect(
      sameChatParticipant(
        { member_type: "member", member_id: "same" },
        { member_type: "agent", member_id: "same" },
      ),
    ).toBe(false);
  });
});
