import { composeChatReferences, splitChatDraft, type ChatReference } from "./document-reference";
import type { Attachment, ChatMessage } from "../types";

export function copyChatAttachmentPath(sessionId: string, messageId: string, attachmentId: string) {
  return (
    "/api/chat/sessions/" +
    encodeURIComponent(sessionId) +
    "/messages/" +
    encodeURIComponent(messageId) +
    "/attachments/" +
    encodeURIComponent(attachmentId) +
    "/draft"
  );
}

const parts = Symbol("chat input messages");
type ChatInput = ChatMessage & { [parts]?: readonly ChatMessage[] };

export function findOriginalChatInputMessage(
  messages: readonly ChatMessage[],
  failed: Pick<ChatMessage, "input_task_id" | "task_id"> & Partial<Pick<ChatMessage, "chat_session_id">>,
): ChatInput | undefined {
  const owner = failed.input_task_id ?? failed.task_id;
  if (!owner) return;
  const seen = new Set<string>();
  const batch = messages.filter((row) => {
    if (row.role !== "user" || row.task_id !== owner || (row.message_kind && row.message_kind !== "message") ||
      (failed.chat_session_id && failed.chat_session_id !== row.chat_session_id) || seen.has(row.id)) return false;
    seen.add(row.id);
    return true;
  });
  const first = batch[0];
  if (!first || batch.length === 1) return first;
  return { ...first, [parts]: batch, content: batch.map((row) => row.content).join("\n\n") };
}

// A cached page may begin mid-turn. Resolve every manual retry from the
// authorized, ordered batch instead of guessing completeness from the page.
export async function loadChatRetryInput(
  ws: string,
  session: string,
  failed: ChatMessage,
  load: (ws: string, session: string, task: string) => Promise<ChatMessage[]>,
) {
  if (!ws || !session || !failed.task_id || failed.chat_session_id !== session || failed.role !== "assistant") {
    throw new Error("Invalid retry target");
  }
  const messages = await load(ws, session, failed.task_id);
  const owner = failed.input_task_id ?? messages[0]?.task_id;
  if (!owner || messages.some((m) => m.role !== "user" || m.chat_session_id !== session || m.task_id !== owner ||
    !m.id || (m.message_kind && m.message_kind !== "message")) || new Set(messages.map((m) => m.id)).size !== messages.length)
    throw new Error("Invalid retry batch");
  const original = findOriginalChatInputMessage(messages, { ...failed, input_task_id: owner });
  if (!original) throw new Error("Chat input no longer available");
  return original;
}

export async function retryChatDraft(
  ws: string,
  sessionId: string,
  original: ChatInput,
  copy: (ws: string, session: string, message: string, id: string) => Promise<Attachment>,
) {
  if (!ws || !sessionId || original.role !== "user" || original.chat_session_id !== sessionId || !original.id) {
    throw new Error("Chat input no longer matches the conversation");
  }
  const attachments: Attachment[] = [];
  const body: string[] = [];
  const references: ChatReference[] = [];
  for (const message of original[parts] ?? [original]) {
    if (message.chat_session_id !== sessionId || !message.id) throw new Error("Invalid chat input");
    const parsed = splitChatDraft(message.content);
    if (parsed.invalidReference) throw new Error("Incomplete quote metadata");
    references.push(...parsed.references);
    let content = parsed.content;
    // Bound memory on the server by copying one object at a time.
    for (const file of message.attachments ?? []) {
      // A just-accepted message may still hold its pre-bind upload in cache.
      // Reject contradictory identities here. The server requires both bindings.
      if (
        !file.id ||
        file.workspace_id !== ws ||
        (file.chat_message_id && file.chat_message_id !== message.id) ||
        (file.chat_session_id && file.chat_session_id !== sessionId)
      )
        throw new Error("Attachment origin mismatch");
      const draft = await copy(ws, sessionId, message.id, file.id);
      if (
        !draft.id ||
        draft.id === file.id ||
        draft.chat_message_id ||
        draft.chat_session_id !== sessionId ||
        draft.workspace_id !== ws ||
        draft.filename !== file.filename ||
        draft.size_bytes !== file.size_bytes
      ) {
        throw new Error("Chat attachment copy was not confirmed");
      }
      const endpoint = "/api/attachments/" + encodeURIComponent(file.id) + "/download";
      const target = draft.markdown_url || "/api/attachments/" + encodeURIComponent(draft.id) + "/download";
      // The desktop editor binds the uploads still referenced in markdown.
      // Mobile may have sent only a chip, with no URL in the text.
      for (const url of new Set([file.markdown_url, file.download_url, file.url, endpoint])) {
        if (!url || !/^(?:https?:\/\/|mc:\/\/|\/)/.test(url)) continue;
        const replacement =
          url === endpoint ? "/api/attachments/" + encodeURIComponent(draft.id) + "/download" : target;
        content = content.replaceAll(url, () => replacement);
      }
      attachments.push(draft);
    }
    body.push(content);
  }
  const content = composeChatReferences(body.filter(Boolean).join("\n\n"), references);
  return {
    id: "retry-" + original.id,
    sessionId,
    content,
    attachments,
    ...(original.quoted_message && { quotedMessage: original.quoted_message }),
  };
}
