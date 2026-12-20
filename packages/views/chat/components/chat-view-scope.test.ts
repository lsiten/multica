// @vitest-environment node
import { expect, it } from "vitest";
import { directoryScopeKey } from "@multica/core/chat/local-directory-store";
import { chatDraftScope, chatViewId } from "./chat-view-scope";

it("keeps the previous non-tab keys so existing drafts are still reachable", () => {
  expect(chatViewId("session")).toBe("session");
  expect(chatDraftScope("ws", "session")).toBe(JSON.stringify(["ws", "session"]));
  expect(directoryScopeKey("ws", "account", "session", "project")).toBe(
    JSON.stringify(["ws", "account", "session", "project"]),
  );
});

it("isolates a second tab even when it opens the same project and chat", () => {
  const a = "first",
    b = "second";
  expect(chatViewId("session", a)).not.toBe(chatViewId("session", b));
  expect(chatDraftScope("ws", null, a)).not.toBe(chatDraftScope("ws", null, b));
  expect(directoryScopeKey("ws", "u", "s", "p", a)).not.toBe(directoryScopeKey("ws", "u", "s", "p", b));
  expect(directoryScopeKey("ws", "u", "s", "p", a)).not.toBe(directoryScopeKey("ws", "u2", "s", "p", a));
  expect(chatDraftScope("ws", "a/b", a)).not.toBe(chatDraftScope("ws", "a", "b/" + a));
});
