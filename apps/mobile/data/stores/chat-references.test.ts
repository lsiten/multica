// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { composeChatReferences, readSentDocumentReferences } from "@multica/core/chat/document-reference";
import { currentSessionEpoch, invalidateSessionEpoch } from "@/data/session-epoch";
import { pinWorkspaceFilePreview } from "@/data/project-directory";
import {
  quoteFile,
  quoteKey,
  removeQuotes,
  restoreChatReferences,
  useChatReferences,
  validateQuotes,
} from "./chat-references";

const source = {
  userId: "user",
  workspaceId: "w",
  workspaceSlug: "slug",
  chatSessionId: "chat",
  projectId: "b",
  resourceId: "r",
  runtimeId: "host",
  rootPath: "/project",
};
const item = {
  file_id: "8e367419-d248-4007-b82a-568bfcc6255a",
  directory: false,
  path: "a.ts",
  directory_id: "c".repeat(64),
  content_revision: "b".repeat(64),
  directory_revision: 1,
};
const key = quoteKey("user", "w", "chat");

describe("chat file snapshots", () => {
  it("rechecks recovered quotes and rejects a late response after a login change", async () => {
    const ref = {
      id: "quote",
      label: "a.ts",
      content: "line",
      source: {
        workspaceId: "w",
        extent: "selection" as const,
        state: "saved" as const,
        contentRevision: item.content_revision,
        resource: {
          kind: "workspace_file" as const,
          id: item.file_id,
          relativePath: item.path,
          fileId: item.file_id,
        },
      },
    };
    restoreChatReferences(key, [ref]);
    const files = useChatReferences.getState().drafts[key]!;
    const signal = new AbortController().signal;
    const resolve = vi.fn(async () => item);
    const validate = vi.fn(async () => false);
    expect(await validateQuotes("other", files, resolve, signal, validate)).toBe(false);
    expect(validate).not.toHaveBeenCalled();
    expect(await validateQuotes(key, files, resolve, signal, validate)).toBe(false);
    expect(validate).toHaveBeenCalledWith(ref, signal);
    expect(
      await validateQuotes(key, files, resolve, signal, async () => {
        invalidateSessionEpoch();
        return true;
      }),
    ).toBe(false);
    expect(resolve).not.toHaveBeenCalled();
    expect(useChatReferences.getState().drafts).toEqual({});
  });

  it("keeps the reviewed revision, rechecks identity, and isolates session and account", async () => {
    const pin = pinWorkspaceFilePreview(source, currentSessionEpoch(), item, 3)!;
    expect(quoteFile(source, pin, "one", true)).toBe(true);
    const files = useChatReferences.getState().drafts[key]!;
    expect(useChatReferences.getState().drafts[quoteKey("user", "w", "other")]).toBeUndefined();
    const signal = new AbortController().signal;
    const resolve = vi.fn(async () => item);
    expect(await validateQuotes("other", files, resolve, signal)).toBe(false);
    expect(resolve).not.toHaveBeenCalled();
    expect(await validateQuotes(key, files, resolve, signal)).toBe(true);
    const message = composeChatReferences(
      "Explain",
      files.map((entry) => entry.reference),
    );
    expect(readSentDocumentReferences(message)[0]).toMatchObject({
      contentRevision: item.content_revision,
      extent: "selection",
      resource: { projectId: "b" },
    });
    for (const change of [
      { file_id: "different" },
      { content_revision: "d".repeat(64) },
      { directory_id: "e".repeat(64) },
      { directory: true },
    ]) {
      expect(await validateQuotes(key, files, async () => ({ ...item, ...change }), signal)).toBe(false);
    }
    expect(quoteFile(source, pin, "two", false)).toBe(true);
    removeQuotes(key, files);
    expect(useChatReferences.getState().drafts[key]?.[0]?.reference.content).toBe("two");
    invalidateSessionEpoch();
    expect(useChatReferences.getState().drafts).toEqual({});
    expect(quoteFile(source, pin, "stale", true)).toBe(false);
  });
});
