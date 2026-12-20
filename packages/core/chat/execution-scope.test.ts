// @vitest-environment node
import { describe, expect, it } from "vitest";
import { canJoinChatContext, resolveChatExecutionScope, selectChatExecutionContext } from "./execution-scope";

describe("required chat projects", () => {
  const restricted = { requires_project: true, project_ids: ["p"], squads: [] };
  it("keeps the old empty binding readable but blocks a new turn and an invitation", () => {
    const scope = resolveChatExecutionScope({
      projects: [],
      squads: [],
      scope: restricted,
      selectedSquadId: null,
      bound: true,
    });
    expect(selectChatExecutionContext(scope, { bound: true, loaded: true })).toMatchObject({
      projectId: null,
      blocked: true,
      missing: true,
    });
    expect(canJoinChatContext(restricted, {})).toBe(false);
    expect(canJoinChatContext(restricted, { projectId: "p" })).toBe(true);
  });
  it("distinguishes unbound squads from hidden or restricted project lists", () => {
    const scope = {
      ...restricted,
      requires_project: false,
      squads: [
        { id: "limited", project_ids: ["p"] },
        { id: "hidden", project_ids: [] },
        { id: "open", project_ids: null },
      ],
    };
    expect(canJoinChatContext(scope, { squadId: "open" })).toBe(true);
    expect(canJoinChatContext(scope, { squadId: "limited" })).toBe(false);
    expect(canJoinChatContext(scope, { squadId: "hidden" })).toBe(false);
    expect(canJoinChatContext(scope, { squadId: "limited", projectId: "p" })).toBe(true);
  });
});
