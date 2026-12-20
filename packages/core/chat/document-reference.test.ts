// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  splitChatDraft,
  matchesChatMessageSource,
  composeChatReferences,
  readSentDocumentReferences,
  readSentMessageReferences,
  type ChatReference,
} from "./document-reference";

const reference: ChatReference = {
  id: "reference",
  label: "Original proposal",
  content: "The paragraph as it was quoted.",
  source: {
    workspaceId: "workspace",
    resource: { kind: "issue", id: "issue", label: "Proposal" },
    revision: 3,
    state: "draft",
    extent: "selection",
  },
};

describe("sent document reference provenance", () => {
  it("recovers resource, revision and draft state without replacing the quoted snapshot", () => {
    const message = composeChatReferences("Review this paragraph", [reference]);
    expect(readSentDocumentReferences(message)).toEqual([{ label: reference.label, ...reference.source }]);
    expect(message).toContain(reference.content);
  });

  it("ignores malformed metadata while retaining a valid adjacent source", () => {
    const valid = composeChatReferences("", [reference]);
    const malformed =
      '<!-- multica-document-reference:{"resource":{"kind":"unknown"}} -->\n<!-- multica-document-reference:{broken} -->';
    expect(readSentDocumentReferences(`${malformed}\n${valid}`)).toHaveLength(1);
  });

  it("does not turn mention-like source labels into an invocation", () => {
    const message = composeChatReferences("", [{ ...reference, label: "mention://agent/someone" }]);
    expect(message).not.toContain("mention://");
    expect(readSentDocumentReferences(message)[0]?.label).toBe("mention://agent/someone");
  });

  it("keeps a message quote's origin and ignores nested reference metadata inside its snapshot", () => {
    const messageSource = {
      workspaceId: "workspace",
      sessionId: "original-chat",
      messageId: "message",
      role: "assistant",
      createdAt: "2026-11-15T13:00:00Z",
      attachmentIds: ["attachment"],
    } as const;
    const nested = composeChatReferences("Original question", [reference]);
    const sent = composeChatReferences("Continue from this message", [
      {
        id: "quoted-message",
        label: "Original answer",
        content: nested,
        messageSource: { ...messageSource, attachmentIds: [...messageSource.attachmentIds] },
      },
    ]);

    expect(readSentMessageReferences(sent)).toEqual([{ label: "Original answer", ...messageSource }]);
    expect(readSentDocumentReferences(sent)).toEqual([]);
    expect(sent).toContain(nested);
  });
});

it("recovers file and message chips for validation without treating quoted code as another source", () => {
  const refs: ChatReference[] = [
    {
      id: "a",
      label: "File",
      content: "first\n```\ntext",
      source: {
        workspaceId: "w",
        resource: {
          kind: "workspace_file",
          id: "file",
          runtimeId: "host",
          workDir: "/folder",
          relativePath: "path",
          fileId: "8484bd51-b105-43c1-81eb-866f3c8fb299",
        },
        contentRevision: "a".repeat(64),
        state: "saved",
        extent: "selection",
      },
    },
    {
      id: "b",
      label: "Source",
      content: "yes",
      messageSource: {
        workspaceId: "w",
        sessionId: "chat",
        messageId: "message",
        role: "assistant",
        createdAt: "now",
      },
    },
  ];
  for (const text of ["Check these", "/note preserve these"]) {
    const previous = composeChatReferences(text, refs);
    const restored = splitChatDraft(previous);
    expect(restored.references).toHaveLength(2);
    expect(restored.references[0]?.source).toEqual(refs[0]?.source);
    expect(composeChatReferences(restored.content, restored.references)).toBe(previous);
  }
  expect(splitChatDraft("regular text")).toEqual({ content: "regular text", references: [] });
});

it("recovers quotes behind a page link or annotation without parsing a fenced example", () => {
  const prefix = "[Current page](mention://issue/123)\n\n";
  const content = composeChatReferences("Review", [reference]);
  const example = "````md\n" + content + "\n````";
  const draft = splitChatDraft(prefix + content + "\n\n" + example);
  expect(draft.references.map((r) => r.source)).toEqual([reference.source]);
  expect(draft.content).toBe(prefix + "Review\n\n" + example);
  expect(splitChatDraft(prefix + content.slice(0, content.indexOf("```text"))).invalidReference).toBe(true);
});

it("checks source identity and the complete set of attachments", () => {
  const source = { workspaceId: "ws", sessionId: "s", messageId: "m", createdAt: "now", role: "user" as const,
    attachmentIds: ["a","b"], authorId: "me" };
  const receipt = { workspace_id: "ws", chat_session_id: "s", message_id: "m", created_at: "now", role: "user" as const,
    attachment_ids: ["b","a"], author_id: "me" };
  expect(matchesChatMessageSource(source, receipt)).toBe(true);
  for (const patch of [{ workspace_id: "other" }, { chat_session_id: "other" }, { message_id: "other" },
    { role: "assistant" as const }, { created_at: "later" }, { author_id: "other" }, { attachment_ids: ["a","a"] }]) {
    expect(matchesChatMessageSource(source, { ...receipt, ...patch })).toBe(false);
  }
  expect(matchesChatMessageSource(source, null)).toBe(false);
});
