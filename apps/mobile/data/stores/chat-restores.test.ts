// @vitest-environment node
import { it, expect } from "vitest";
import { useChatRestores, useChatDraftsStore } from "./chat-drafts-store";

it("holds a durable edit behind a live draft and only consumes each restore once", () => {
  const item = { id: "one", serverId: "one", sessionId: "session", content: "server text" };
  const drafts = useChatDraftsStore.getState();
  drafts.setDraft("session", "draft");
  const store = useChatRestores.getState();
  store.enqueue(item);
  store.enqueue(item);
  expect(store.accept(item)).toBe(false);
  expect(useChatDraftsStore.getState().drafts.session).toBe("draft");
  expect(useChatRestores.getState().pending.session).toHaveLength(1);
  drafts.clearDraft("session");
  expect(store.accept(item)).toBe(true);
  expect(useChatDraftsStore.getState().drafts.session).toBe("server text");
  expect(useChatRestores.getState().applied.one).toBe(true);
  store.enqueue(item);
  expect(useChatRestores.getState().pending.session).toHaveLength(0);
});
