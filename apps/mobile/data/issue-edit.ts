import { z } from "zod";
import type { UpdateIssueRequest } from "@multica/core/types";
import { stripChannelMediaMarkers } from "@multica/core/types/attachment-url";

export interface IssueText {
  title: string;
  description: string;
  description_revision?: number;
}

/** Keep server-owned media markers in the baseline, outside editable text. */
export function buildIssueTextUpdate(
  title: string,
  description: string,
  base: IssueText,
): UpdateIssueRequest {
  const patch: UpdateIssueRequest = {};
  if (title.trim() !== base.title.trim()) {
    patch.title = title.trim();
    patch.title_base = base.title;
  }
  if (description.trim() !== stripChannelMediaMarkers(base.description).trim()) {
    patch.description = description.trim();
    patch.description_base = base.description;
    if (base.description_revision !== undefined)
      patch.description_base_revision = base.description_revision;
  }
  return patch;
}

/** Keep edits only to fields the author actually changed before the conflict. */
export function resolveIssueText(
  base: IssueText,
  draft: IssueText,
  latest: IssueText,
  keepEdits: boolean,
): IssueText {
  const changes = buildIssueTextUpdate(draft.title, draft.description, base);
  return {
    title: keepEdits && changes.title !== undefined ? draft.title : latest.title,
    description:
      keepEdits && changes.description !== undefined
        ? draft.description
        : stripChannelMediaMarkers(latest.description),
  };
}

export function isIssueTextConflict(status: number, body: unknown) {
  return (
    status === 409 &&
    !!body &&
    typeof body === "object" &&
    "code" in body &&
    (body.code === "revision_conflict" || body.code === "issue_description_merge_conflict")
  );
}

const mergeConflictSchema = z.object({
  code: z.literal("issue_description_merge_conflict"),
  actual_revision: z.number().int().nonnegative(),
  content: z.string(),
});

export function mergeConflictSnapshot(body: unknown) {
  return mergeConflictSchema.safeParse(body).data;
}

// The collaboration service can be ahead of the ordinary issue projection.
export function conflictReviewText(
  current: { title: string; description: string | null; description_revision?: number },
  merge: ReturnType<typeof mergeConflictSnapshot>,
): IssueText {
  const newer = merge && (current.description_revision ?? -1) < merge.actual_revision;
  return {
    title: current.title,
    description: newer ? merge.content : (current.description ?? ""),
    description_revision: newer ? merge.actual_revision : current.description_revision,
  };
}
