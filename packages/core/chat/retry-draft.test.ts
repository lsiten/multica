// @vitest-environment node
import { it, expect, vi } from "vitest";
import { findOriginalChatInputMessage, loadChatRetryInput, retryChatDraft } from "./retry-draft";
import { chatPolicyFromDraft } from "./autonomy";
import type { Attachment, ChatMessage } from "../types";
const file: Attachment = {
  id: "original",
  workspace_id: "w",
  chat_session_id: "chat",
  chat_message_id: "msg",
  issue_id: null,
  comment_id: null,
  uploader_id: "me",
  uploader_type: "member",
  filename: "readme.txt",
  size_bytes: 20,
  url: "file",
  download_url: "download",
  markdown_url: "file",
  created_at: "now",
  content_type: "text/plain",
};
const input: ChatMessage = {
  id: "msg",
  chat_session_id: "chat",
  role: "user",
  task_id: "input",
  content: "read",
  attachments: [file],
  created_at: "now",
};
it("uses independent draft attachments and keeps the sent input intact", async () => {
  const copy = vi.fn(async () => ({ ...file, id: "copy", chat_message_id: null }));
  const draft = await retryChatDraft("w", "chat", input, copy);
  expect(copy).toHaveBeenCalledWith("w", "chat", "msg", "original");
  expect(draft).toMatchObject({ content: "read", attachments: [{ id: "copy", chat_message_id: null }] });
  expect(input.attachments?.[0]?.id).toBe("original");
  await expect(retryChatDraft("w", "other", input, copy)).rejects.toThrow();
  await expect(retryChatDraft("w", "chat", input, async () => file)).rejects.toThrow();
});
it("validates exact whole-number limits on all clients", () => {
  expect(chatPolicyFromDraft({ duration: "86400", tokens: "0", cost: "8" })).toMatchObject({
    max_duration_seconds: 86400,
    max_token_count: 0,
    max_cost_usd_ticks: 8,
  });
  for (const duration of ["86401", "-1", "3.1", "0x10", "1e2"])
    expect(chatPolicyFromDraft({ duration, tokens: "3", cost: "0" })).toBeNull();
});

it("rewrites embedded attachment URLs to the new draft without rewriting prose or referencing the original ID", async () => {
  const draft = await retryChatDraft(
    "w",
    "chat",
    { ...input, content: "original notes [file](/api/attachments/original/download)" },
    async () => ({ ...file, id: "copy", chat_message_id: null, markdown_url: "/api/attachments/copy/download" }),
  );
  expect(draft.content).toBe("original notes [file](/api/attachments/copy/download)");
});

it("confirms a cached pre-bind upload with the server and rejects conflicting bindings before copying", async () => {
  const copy = vi.fn(async () => ({ ...file, id: "copy", chat_message_id: null }));
  const local = { ...file, chat_message_id: null, chat_session_id: null };
  const draft = await retryChatDraft("w", "chat", { ...input, attachments: [local] }, copy);
  expect(draft.attachments[0]?.id).toBe("copy");
  for (const conflicting of [
    { chat_session_id: "other" },
    { chat_message_id: "other" },
    { workspace_id: "other" },
  ]) {
    await expect(
      retryChatDraft("w", "chat", { ...input, attachments: [{ ...local, ...conflicting }] }, copy),
    ).rejects.toThrow();
  }
  expect(copy).toHaveBeenCalledTimes(1);
});

it("restores all delivered instructions and copies files under their own message ids", async () => {
  const other = { ...file, id: "other", chat_message_id: "followup" };
  const followup = { ...input, id: "followup", content: "Do not publish", attachments: [other] };
  const batch = findOriginalChatInputMessage([input, followup, { ...input, task_id: "next", id: "later" }],
    { task_id: "child", input_task_id: "input" });
  const copy = vi.fn(async (_ws: string, _session: string, _message: string, id: string) =>
    ({ ...file, id: "draft-" + id, chat_message_id: null }));
  const draft = await retryChatDraft("w", "chat", batch!, copy);
  expect(draft.content).toBe("read\n\nDo not publish");
  expect(copy.mock.calls).toEqual([["w","chat","msg","original"], ["w","chat","followup","other"]]);
  expect(draft.attachments.map((file) => file.id)).toEqual(["draft-original","draft-other"]);
  await expect(loadChatRetryInput("w","chat", { ...input, role: "assistant", input_task_id: "input" },
    async () => [input, { ...followup, task_id: "other" }])).rejects.toThrow();
  await expect(retryChatDraft("w","chat", { ...input, content: "<!-- multica-document-reference:broken -->" },copy)).rejects.toThrow();
});
