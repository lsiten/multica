// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  buildIssueTextUpdate,
  resolveIssueText,
  isIssueTextConflict,
  mergeConflictSnapshot,
  conflictReviewText,
} from "./issue-edit";

const marker = "<!-- multica:channel-media:00000000-0000-4000-8000-000000000001 -->";
const base = { title: "Original", description: "Body" + marker };
const latest = { title: "Current title", description: "Current" + marker };

describe("mobile issue edits", () => {
  it("sends only the changed field and freezes its original value", () => {
    expect(buildIssueTextUpdate("  Updated title  ", " Body ", base)).toEqual({
      title: "Updated title",
      title_base: "Original",
    });
    expect(buildIssueTextUpdate("Original", "", base)).toEqual({
      description: "",
      description_base: base.description,
    });
    expect(buildIssueTextUpdate("Original", "Body", base)).toEqual({});
  });
  it("keeps the local description on request and adopts the server's independently changed title", () => {
    const merged = resolveIssueText(base, { title: "Original", description: "Dictated" }, latest, true);
    expect(merged).toEqual({ title: "Current title", description: "Dictated" });
    expect(buildIssueTextUpdate(merged.title, merged.description, latest)).toEqual({
      description: "Dictated",
      description_base: latest.description,
    });
  });
  it("can adopt the latest fields without putting hidden markers in the editor", () => {
    const draft = { title: "Edited", description: "Body" };
    expect(resolveIssueText(base, draft, latest, false)).toEqual({
      title: "Current title",
      description: "Current",
    });
    expect(resolveIssueText(base, draft, latest, true)).toEqual({
      title: "Edited",
      description: "Current",
    });
  });
});

it("opens the same conflict review for revision drift and live description merges", () => {
  expect(isIssueTextConflict(409, { code: "issue_description_merge_conflict" })).toBe(true);
  expect(isIssueTextConflict(409, { code: "revision_conflict" })).toBe(true);
  expect(isIssueTextConflict(409, { code: "title_exists" })).toBe(false);
  expect(isIssueTextConflict(503, { code: "revision_conflict" })).toBe(false);
});

it("shows the collab revision while the issue is catching up and accepts a later projection", () => {
  const snapshot = mergeConflictSnapshot({
    code: "issue_description_merge_conflict",
    actual_revision: 3,
    content: "Theirs",
  });
  expect(conflictReviewText({ ...base, description_revision: 2 }, snapshot)).toEqual({
    title: base.title,
    description: "Theirs",
    description_revision: 3,
  });
  expect(conflictReviewText({ ...latest, description_revision: 4 }, snapshot)).toEqual({
    ...latest,
    description_revision: 4,
  });
  expect(conflictReviewText(base, undefined)).toEqual(base);
  expect(mergeConflictSnapshot({ code: "revision_conflict", content: "other" })).toBeUndefined();
  expect(
    mergeConflictSnapshot({
      code: "issue_description_merge_conflict",
      actual_revision: "bad",
      content: "no",
    }),
  ).toBeUndefined();
});

it("pins the description revision the phone actually edited and rebases only after review", () => {
  const loaded = { ...base, description_revision: 0 };
  expect(buildIssueTextUpdate(base.title, "Mine", loaded)).toEqual({
    description: "Mine",
    description_base: base.description,
    description_base_revision: 0,
  });
  expect(buildIssueTextUpdate("Other title", "Body", loaded)).not.toHaveProperty(
    "description_base_revision",
  );
  const fresh = conflictReviewText({ ...latest, description_revision: 7 }, undefined);
  const mine = resolveIssueText(loaded, { title: base.title, description: "Mine" }, fresh, true);
  expect(buildIssueTextUpdate(mine.title, mine.description, fresh)).toEqual({
    description: "Mine",
    description_base: latest.description,
    description_base_revision: 7,
  });
});
