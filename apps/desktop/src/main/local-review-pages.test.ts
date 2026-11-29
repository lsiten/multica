// @vitest-environment node
import { expect, it, vi } from "vitest";
import { requestLocalReviewPage } from "./local-review-request";

const request = { task_id: "task", workspace_id: "ws", runtime_id: "runtime", path: "/repo", target: "main", action: "file", version_id: "a".repeat(64), file_path: "file.txt" };
const profile = { name: "desktop", port: 12345 };
const health = { profile: "desktop", local_review_paging_supported: true, workspaces: [{ id: "ws", runtimes: ["runtime"] }] };
const response = { version_id: request.version_id, path: "file.txt", preview: "text", page: { lines: [], next_line: 0, has_more: false } };

it("uses a single verified profile for paging", async () => {
  const review = vi.fn().mockResolvedValue(response);
  expect(await requestLocalReviewPage(request, { resolveProfile: async () => profile, health: async () => health, review })).toMatchObject({ ...response, runtime_id: "runtime" });
  expect(review).toHaveBeenCalledWith(profile, expect.objectContaining({ action: "file", runtime_id: "runtime" }), undefined);
});
it("returns null without dispatching to a foreign runtime", async () => {
  const review = vi.fn();
  expect(await requestLocalReviewPage(request, { resolveProfile: async () => profile, health: async () => ({ ...health, workspaces: [] }), review })).toBeNull();
  expect(review).not.toHaveBeenCalled();
});
it("rejects an old owning daemon before dispatch", async () => {
  const review = vi.fn();
  await expect(requestLocalReviewPage(request, { resolveProfile: async () => profile, health: async () => ({ ...health, local_review_paging_supported: false }), review })).rejects.toThrow("local_review_paging_upgrade_required");
  expect(review).not.toHaveBeenCalled();
});

it("preserves cancellation through the owned daemon request", async () => {
  const controller = new AbortController();
  const review = vi.fn().mockResolvedValue(response);
  await requestLocalReviewPage(request, { resolveProfile: async () => profile, health: async () => health, review }, controller.signal);
  expect(review).toHaveBeenCalledWith(profile, expect.objectContaining({ task_id: "task" }), controller.signal);
});

it("does not dispatch after cancellation during profile selection", async () => {
  const controller = new AbortController();
  const review = vi.fn();
  const healthRead = vi.fn();
  await expect(requestLocalReviewPage(request, {
    resolveProfile: async () => { controller.abort(); return profile; },
    health: healthRead,
    review,
  }, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
  expect(healthRead).not.toHaveBeenCalled();
  expect(review).not.toHaveBeenCalled();
});

it("requires separate index support even when paging is available", async () => {
  const review = vi.fn();
  await expect(requestLocalReviewPage({ ...request, action: "index" }, { resolveProfile: async () => profile, health: async () => health, review })).rejects.toThrow("local_review_index_upgrade_required");
  expect(review).not.toHaveBeenCalled();
});

it("keeps checkout project and unresolved runtime authorization on the server", async () => {
  const review = vi.fn();
  const transport = { resolveProfile: async () => profile, health: async () => health, review };
  expect(await requestLocalReviewPage({ task_id: "task", workspace_id: "ws", path: "/repo", scope: "checkout", action: "branches" }, transport)).toBeNull();
  expect(await requestLocalReviewPage({ project_resource_id: "resource", workspace_id: "ws", runtime_id: "runtime", path: "/repo", scope: "checkout", action: "branches" }, transport)).toBeNull();
  expect(review).not.toHaveBeenCalled();
});

it("preserves checkout scope and known owning runtime for branch reads", async () => {
  const review = vi.fn().mockResolvedValue({ branches: ["refs/heads/main"] });
  expect(await requestLocalReviewPage({ ...request, action: "branches", scope: "checkout", version_id: undefined }, { resolveProfile: async () => profile, health: async () => health, review })).toMatchObject({ branches: ["refs/heads/main"] });
  expect(review).toHaveBeenCalledWith(profile, expect.objectContaining({ scope: "checkout", task_id: "task", runtime_id: "runtime" }), undefined);
});

it("forwards metadata-only checkout comparisons to the owning Desktop daemon", async () => {
  const version = "b".repeat(64);
  const manifest = {
    version_id: version, git_metadata_only: true,
    header: { repository: "/repo", branch: "feature", target: "main", head: "c".repeat(40), target_head: "d".repeat(40),
      base: "d".repeat(40), dirty: false, committed: true },
    page: { files: [], total_files: 0, next_offset: 0, has_more: false, additions: 0, deletions: 0 },
    review: { snapshot_id: version, state: "draft", comment: "", merged_commit: "", events: [] },
  };
  const review = vi.fn().mockImplementation(async (_profile, input: { readonly git_metadata_only?: boolean }) => {
    if (!input.git_metadata_only) throw new Error("Desktop daemon request lost its metadata-only option");
    return manifest;
  });
  await expect(requestLocalReviewPage({
    task_id: "task", workspace_id: "ws", runtime_id: "runtime", path: "/repo",
    target: "main", scope: "checkout", action: "git_manifest", git_scope: "branch", git_metadata_only: true,
  }, { resolveProfile: async () => profile, health: async () => health, review })).resolves.toEqual({ ...manifest, runtime_id: "runtime" });
});

it.each(["submit", "approve", "request_changes", "merge", "merge_selected", "stage", "unstage", "commit"])("rejects retired %s before resolving a profile", async (action) => {
  const resolveProfile = vi.fn();
  const review = vi.fn();
  await expect(requestLocalReviewPage({ ...request, action }, { resolveProfile, health: async () => health, review })).rejects.toThrow("local_review_workflow_retired");
  expect(resolveProfile).not.toHaveBeenCalled();
  expect(review).not.toHaveBeenCalled();
});
