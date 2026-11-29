// @vitest-environment node
import { expect, it } from "vitest";
import { pagedReviewRequestSchema, parsePagedReviewResponse } from "./local-review-pages";

const version = "a".repeat(64);
const index = "b".repeat(64);
const head = "c".repeat(40);
const scope = { task_id: "task", workspace_id: "ws", path: "/repo", target: "feature" };

it("parses index status without conflating it with a target diff manifest", () => {
  const request = pagedReviewRequestSchema.parse({ ...scope, action: "index", target: "" });
  expect(parsePagedReviewResponse(request, { kind: "index", version_id: version, status: { branch: "feature", head, index_id: index, files: [] } })).toMatchObject({ kind: "index", version_id: version });
});

it("accepts metadata-only index status for a selected checkout side", () => {
  const request = pagedReviewRequestSchema.parse({ ...scope, action: "index", scope: "checkout", index_side: "unstaged" });
  const response = { kind: "index", status: { branch: "feature", head, index_id: index, files: [] } };
  expect(parsePagedReviewResponse(request, response)).toEqual(response);
  expect(() => parsePagedReviewResponse({ ...request, index_side: undefined }, response)).toThrow("Index version missing");
  expect(() => parsePagedReviewResponse(request, { ...response, unstaged_version_id: "invalid" })).toThrow();
});

it("accepts old checkout overview responses and validates a selected file's pinned index", () => {
  const overview = pagedReviewRequestSchema.parse({ ...scope, action: "index", scope: "checkout", index_side: "overview" });
  const response = { kind: "index", status: { branch: "feature", head, index_id: index, files: [] } };
  expect(parsePagedReviewResponse(overview, response)).toEqual(response);
  expect(parsePagedReviewResponse(overview, { ...response, version_id: version, staged_version_id: version }))
    .toEqual({ ...response, version_id: version, staged_version_id: version });
  expect(() => pagedReviewRequestSchema.parse({ ...overview, file_path: "edited.txt" })).toThrow();
  const selected = { ...overview, index_side: "unstaged", file_path: "edited.txt" };
  expect(() => pagedReviewRequestSchema.parse(selected)).toThrow();
  const pinned = pagedReviewRequestSchema.parse({ ...selected, index_id: index, head, branch: "feature" });
  expect(parsePagedReviewResponse(pinned, { ...response, unstaged_version_id: version })).toEqual({ ...response, unstaged_version_id: version });
  expect(() => parsePagedReviewResponse(pinned, { ...response, status: { ...response.status, head: "d".repeat(40) } }))
    .toThrow("Checkout changed; refresh before opening a file");
});

it("limits the index side selector to checkout index reads", () => {
  const request = { ...scope, action: "index", scope: "checkout", index_side: "staged" };
  expect(pagedReviewRequestSchema.parse(request)).toMatchObject(request);
  expect(() => pagedReviewRequestSchema.parse({ ...request, scope: "run" })).toThrow();
  expect(() => pagedReviewRequestSchema.parse({ ...request, action: "repositories" })).toThrow();
  expect(() => pagedReviewRequestSchema.parse({ ...request, index_side: "working" })).toThrow();
});

it("requires reviewed index and explicit selected files for staging", () => {
  const request = { ...scope, action: "stage", version_id: version, snapshot_id: version, index_id: index, branch: "feature", head, paths: ["app.ts"], command_id: "stage-once" };
  expect(pagedReviewRequestSchema.parse(request)).toMatchObject(request);
  expect(() => pagedReviewRequestSchema.parse({ ...request, index_id: undefined })).toThrow();
  expect(() => pagedReviewRequestSchema.parse({ ...request, paths: [] })).toThrow();
});

it("rejects a commit result for another branch or index", () => {
  const request = pagedReviewRequestSchema.parse({ ...scope, action: "commit", version_id: version, snapshot_id: version, index_id: index, branch: "feature", head, message: "commit", command_id: "commit-once" });
  const result = { kind: "index_result", result: { commit: { commit: "d".repeat(40), parent: head, tree: "e".repeat(40), branch: "other", index_id: index } } };
  expect(() => parsePagedReviewResponse(request, result)).toThrow();
});
