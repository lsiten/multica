// @vitest-environment jsdom

import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearRegisteredWorkspaceDrafts, resetAllRegisteredDrafts } from "../drafts/cleanup-registry";
import { attachmentToDraftUpload } from "../drafts/draft-upload";
import { defaultStorage } from "../platform/storage";
import type { Attachment } from "../types";
import { createSafeId } from "../utils";
import type { ChatReference } from "./document-reference";
import { usePromptStash, type PromptStash, type PromptStashScope } from "./prompt-stash";

const scope: PromptStashScope = {
  userId: "member", workspaceId: "workspace", workspaceSlug: "team", draftKey: "session",
};
const file: Attachment = {
  id: "upload", workspace_id: scope.workspaceId, uploader_type: "member", uploader_id: scope.userId,
  issue_id: null, comment_id: null, chat_message_id: null, chat_session_id: scope.draftKey,
  filename: "evidence.png", size_bytes: 137, content_type: "image/png", created_at: "2026-10-02T03:00:00Z",
  url: "/files/upload", markdown_url: "/api/attachments/upload/download",
  download_url: "/files/upload?inline=secret", attachment_download_url: "/files/upload?download=secret",
};
const reference: ChatReference = {
  id: "selection", label: "Plan", content: "Specific requirements",
  source: { workspaceId: scope.workspaceId, resource: { kind: "issue", id: "issue" }, state: "saved", extent: "selection" },
};

function keys() {
  return defaultStorage.keys!().filter(key => key.startsWith("multica_chat_prompt_stash:"));
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  for (const key of keys()) defaultStorage.removeItem(key);
});

describe("manual prompt stash", () => {
  it("survives remount with uploaded files and intentional references but no signed links or reply bindings", () => {
    const { result, unmount } = renderHook(() => usePromptStash(scope));
    const quotedMessage = { id: "original", role: "assistant" as const, content: "Earlier excerpt", human_request_id: "expired" };
    const upload = { ...attachmentToDraftUpload(file), attachment: { ...file, token: "secret" } };
    act(() => {
      expect(result.current.save({
        content: "  Keep the markdown\n", uploads: [upload], references: [reference], quotedMessage,
      })).toBe("saved");
    });
    expect(keys()).toHaveLength(1);
    expect(defaultStorage.getItem(keys()[0]!)).not.toMatch(/secret|expired|human_request_id/);
    unmount();
    const restored = renderHook(() => usePromptStash(scope));
    expect(restored.result.current.entries).toMatchObject([{
      content: "  Keep the markdown\n", references: [reference],
      quotedMessage: { id: "original", role: "assistant", content: "Earlier excerpt" },
      attachments: [{ id: file.id, markdown_url: file.markdown_url, download_url: "" }],
    }]);
  });

  it("isolates accounts, recycled slugs and conversations, including new chats and stale callbacks", () => {
    const { result, rerender } = renderHook<PromptStash, PromptStashScope | null>(
      current => usePromptStash(current), { initialProps: scope },
    );
    const first = result.current;
    act(() => { expect(first.save({ content: "Private" })).toBe("saved"); });
    const id = result.current.entries[0]!.id;
    for (const change of [
      { userId: "another" }, { workspaceId: "recycled" }, { draftKey: "__new__" }, { draftKey: "other" },
    ]) {
      rerender({ ...scope, ...change });
      expect(result.current.entries).toEqual([]);
      expect(result.current.remove(id)).toBe(false);
      expect(first.save({ content: "Late edit" })).toBe("unavailable");
    }
    rerender(null);
    expect(result.current.unavailable).toBe(true);
    expect(result.current.save({ content: "Anonymous" })).toBe("unavailable");
    rerender(scope);
    expect(result.current.entries.map(entry => entry.content)).toEqual(["Private"]);
  });

  it("keeps two mounted composers and storage changes in sync without discarding siblings", () => {
    const left = renderHook(() => usePromptStash(scope));
    const right = renderHook(() => usePromptStash(scope));
    const now = vi.spyOn(Date, "now").mockReturnValue(100);
    act(() => { left.result.current.save({ content: "First" }); });
    const firstKey = keys()[0]!;
    now.mockReturnValue(200);
    act(() => { right.result.current.save({ content: "Second" }); });
    expect(left.result.current.entries.map(entry => entry.content)).toEqual(["Second", "First"]);
    const newer = left.result.current.entries[0]!;
    defaultStorage.setItem(firstKey, "{broken");
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key: firstKey })); });
    expect(right.result.current.entries).toEqual([newer]);
    act(() => { expect(left.result.current.remove(newer.id)).toBe(true); });
    expect(right.result.current.entries).toEqual([]);
    expect(defaultStorage.getItem(firstKey)).toBe("{broken");
  });

  it("refuses partial uploads, empty prompts and cross-scope input", () => {
    const { result } = renderHook(() => usePromptStash(scope));
    expect(result.current.save({ content: " \n " })).toBe("empty");
    for (const status of ["uploading", "interrupted", "failed"] as const) {
      expect(result.current.save({ content: "Keep me",
        uploads: [{ status, clientUploadId: "pending", filename: "pending.pdf", size: 12 }],
      })).toBe("uploads_pending");
    }
    for (const other of [
      { workspace_id: "another" }, { chat_session_id: "different" }, { uploader_id: "someone" }, { uploader_type: "agent" },
    ]) {
      expect(result.current.save({ content: "Keep me", uploads: [attachmentToDraftUpload({ ...file, ...other })] })).toBe("unavailable");
    }
    expect(result.current.save({ content: "Keep me",
      references: [{ ...reference, source: { ...reference.source!, workspaceId: "another" } }],
    })).toBe("unavailable");
    expect(keys()).toEqual([]);
  });

  it("keeps the editor's save unacknowledged if storage throws or silently drops writes", () => {
    const { result } = renderHook(() => usePromptStash(scope));
    vi.spyOn(defaultStorage, "setItem")
      .mockImplementationOnce(() => { throw new Error("quota"); })
      .mockImplementationOnce(() => {});
    expect(result.current.save({ content: "Not saved" })).toBe("unavailable");
    expect(result.current.save({ content: "Still here" })).toBe("unavailable");
    expect(result.current.entries).toEqual([]);
    act(() => { expect(result.current.save({ content: "Saved" })).toBe("saved"); });
    vi.spyOn(defaultStorage, "removeItem").mockImplementationOnce(() => { throw new Error("denied"); });
    expect(result.current.remove(result.current.entries[0]!.id)).toBe(false);
    expect(result.current.entries[0]?.content).toBe("Saved");
  });

  it("refuses the 101st entry and makes room only after explicit removal", () => {
    const { result } = renderHook(() => usePromptStash(scope));
    act(() => { result.current.save({ content: "Oldest" }); });
    const first = result.current.entries[0]!;
    const key = keys()[0]!;
    for (let i = 1; i < 100; i++) {
      const id = createSafeId();
      defaultStorage.setItem(key.replace(first.id, id), JSON.stringify({ ...first, id, createdAt: first.createdAt + i }));
    }
    act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
    expect(result.current.entries).toHaveLength(100);
    expect(result.current.save({ content: "Overflow" })).toBe("full");
    expect(result.current.entries.at(-1)).toEqual(first);
    act(() => { expect(result.current.remove(first.id)).toBe(true); });
    act(() => { expect(result.current.save({ content: "Fits now" })).toBe("saved"); });
    expect(result.current.entries).toHaveLength(100);
  });

  it("cleans only the departed workspace and drops in-memory access on logout", () => {
    const current = renderHook(() => usePromptStash(scope));
    const other = renderHook(() => usePromptStash({ ...scope, workspaceId: "other", workspaceSlug: "team-b" }));
    act(() => {
      current.result.current.save({ content: "Private" });
      other.result.current.save({ content: "Other workspace" });
    });
    clearRegisteredWorkspaceDrafts(defaultStorage, scope.workspaceSlug);
    expect(keys()).toHaveLength(1);
    expect(defaultStorage.getItem(keys()[0]!)).toContain("Other workspace");
    act(() => { resetAllRegisteredDrafts(); });
    expect(current.result.current.entries).toEqual([]);
    expect(other.result.current.entries).toEqual([]);
    expect(other.result.current.save({ content: "After logout" })).toBe("unavailable");
  });
});
