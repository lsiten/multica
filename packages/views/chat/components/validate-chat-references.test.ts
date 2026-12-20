// @vitest-environment node
import { expect, it, vi } from "vitest";
import type { ChatReference } from "@multica/core/chat";
import { validateChatReference } from "./validate-chat-references";

const resolve = vi.hoisted(() => vi.fn());
vi.mock("@multica/core/api", () => ({ api: { resolveWorkspaceItem: resolve } }));
const source = {
  workspaceId: "w",
  state: "saved",
  extent: "selection",
  contentRevision: "rev",
  resource: {
    kind: "workspace_file",
    id: "ref",
    fileId: "file",
    runtimeId: "host",
    relativePath: "app.ts",
    workDir: "/repo",
    taskId: "task",
  },
} as const;
const ref: ChatReference = { id: "a", label: "app.ts", content: "sample", source };

it("validates the file identity and revision independently of its display path", async () => {
  const signal = new AbortController().signal;
  const item = { path: "app.ts", file_id: "file", content_revision: "rev", directory: false };
  await expect(validateChatReference("other", ref, signal)).resolves.toBe(false);
  expect(resolve).not.toHaveBeenCalled();
  resolve
    .mockResolvedValueOnce(item)
    .mockResolvedValueOnce({ ...item, file_id: "replacement" })
    .mockResolvedValueOnce({ ...item, content_revision: "new" });
  await expect(validateChatReference("w", ref, signal)).resolves.toBe(true);
  await expect(validateChatReference("w", ref, signal)).resolves.toBe(false);
  await expect(validateChatReference("w", ref, signal)).resolves.toBe(false);
});
