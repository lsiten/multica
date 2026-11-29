import { z } from "zod";
import { workspaceFileContentSchema } from "../types/local-review-pages";
import { workspaceContentRevisionSchema } from "./workspace-item";

export const WORKSPACE_REVIEW_PREVIEW_LIMIT = 4096;
export const WORKSPACE_REVIEW_PREVIEW_PEER_WAIT_MS = 3000;
export const workspacePreviewOffsetSchema = z.int().positive().max(2 ** 31 - 1 - WORKSPACE_REVIEW_PREVIEW_LIMIT);

const changedPreviewSchema = z.strictObject({ file_changed: z.literal(true) });
const previewSchema = z.strictObject({
  path: z.string().min(1).max(1024),
  content_revision: workspaceContentRevisionSchema,
  content: workspaceFileContentSchema.shape.content.extend({
    text: z.string().max(WORKSPACE_REVIEW_PREVIEW_LIMIT),
  }).strict(),
});

export function parsePreviewRange(raw: unknown, expected: {
  readonly path: string;
  readonly revision: string;
  readonly size?: number;
  readonly offset: number;
  readonly limit: number;
}) {
  if (changedPreviewSchema.safeParse(raw).success) {
    throw new Error("Workspace file changed. Open it again to read the current version.");
  }
  const result = previewSchema.safeParse(raw);
  if (!result.success || result.data.path !== expected.path || result.data.content_revision !== expected.revision) return null;
  const { content } = result.data;
  const bytes = new TextEncoder().encode(content.text).length;
  const remaining = content.size - expected.offset;
  const maximum = Math.min(remaining, expected.limit);
  const minimum = remaining <= expected.limit ? maximum : maximum - 3;
  if (content.offset !== expected.offset || content.next_offset !== expected.offset + bytes ||
      bytes > maximum || bytes < minimum || content.has_more !== (content.next_offset < content.size) ||
      (expected.size !== undefined && content.size !== expected.size) ||
      /[\p{Cc}\p{Cs}]/u.test(content.text.replace(/[\t\r\n]/g, ""))) return null;
  return content;
}
