// @vitest-environment node
import { it, expect } from "vitest";
import type { HumanRequest } from "@multica/core/types";
import { textRequests, resolveTextAnswer } from "./human-text-reply";

const target = { channel: "chat" as const, scopeId: "conversation", workspaceId: "workspace" };
const request: HumanRequest = {
  id: "one",
  workspace_id: "workspace",
  chat_session_id: "conversation",
  recipient_id: "me",
  issue_id: null,
  project_id: null,
  agent_id: "agent",
  source_task_id: "source",
  response_task_id: null,
  revision: 4,
  can_respond: true,
  response: null,
  status: "pending",
  expires_at: "2099-02-03T00:00:00Z",
  payload: {
    key: "key",
    title: "Pick",
    kind: "choice",
    choices: [
      { id: "a", label: "First" },
      { id: "b", label: "Second" },
    ],
    steps: [],
    action_label: "Answer",
    next: "Proceed",
    response_mode: "chat_or_card",
  },
};
it("only lets the designated member bind a pending text-capable request in the current context", () => {
  expect(
    textRequests(
      [
        request,
        { ...request, chat_session_id: "other" },
        { ...request, workspace_id: "other" },
        { ...request, recipient_id: "someone" },
        { ...request, payload: { ...request.payload, response_mode: "card_only" } },
        { ...request, payload: { ...request.payload, kind: "manual" } },
        { ...request, payload: { ...request.payload, kind: "confirmation" } },
        { ...request, expires_at: "2000-01-01T00:00:00Z" },
      ],
      target,
      "me",
    ),
  ).toEqual([request]);
});
it("requires a choice of target on ambiguity and rejects revisions changed since preview", () => {
  const seen = { id: request.id, revision: 4 };
  const rows = [request, { ...request, id: "two" }];
  expect(resolveTextAnswer(rows, "A", null, null).kind).toBe("ambiguous");
  expect(resolveTextAnswer(rows, "A", seen, null)).toMatchObject({
    kind: "answer",
    answer: { answer: "a", revision: 4 },
  });
  expect(resolveTextAnswer([{ ...request, revision: 5 }], "A", null, seen).kind).toBe("stale");
  expect(resolveTextAnswer([], "A", seen, seen).kind).toBe("stale");
});
it("requires explicit binding for input and never infers a decision from discussion", () => {
  const input = { ...request, payload: { ...request.payload, kind: "input" as const, choices: [] } };
  expect(resolveTextAnswer([input], "Proceed", null, null).kind).toBe("unmatched");
  expect(resolveTextAnswer([input], "Proceed", { id: input.id, revision: 4 }, null).kind).toBe("answer");
  expect(resolveTextAnswer([request], "I would prefer A but B also works", null, null).kind).toBe(
    "unmatched",
  );
});
