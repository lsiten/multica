// @vitest-environment node
import { expect, it, vi } from "vitest";
import { pagedReviewRequestSchema, type PagedReviewInput } from "../types/local-review-pages";
import { readWorkspacePeerBranches, WorkspacePeerGitReader, type WorkspacePeerGitRead } from "./workspace-review-git";

const bound = { scope: "checkout", task_id: "task", workspace_id: "ws", path: "/checkout" } as const;
const head = "a".repeat(40);
const index = "b".repeat(64);
const parent = "c".repeat(64);
const leaf = "d".repeat(64);
const path = "app/example.ts";
const metadata = { path, status: "M", preview: "text", additions: 1, deletions: 0 };
const header = { repository: bound.path, branch: "work", target: "main", head, target_head: head, base: head, committed: true, dirty: false };
const select = { action: "git_manifest", git_scope: "branch", target: "main", git_metadata_only: true } as const;
const file = { action: "file", version_id: leaf, target: "main", file_path: path, limit: 200 } as const;
const request = (input: Partial<PagedReviewInput>) => pagedReviewRequestSchema.parse({ ...bound, ...input });
const manifest = (version: string, extra: Record<string, unknown> = {}) => ({
  version_id: version,
  review: { snapshot_id: version, state: "draft", comment: "", merged_commit: "" },
  header, page: { files: [metadata], total_files: 1, next_offset: 1, has_more: false, additions: 1, deletions: 0 }, ...extra,
});

it("stops branch pagination at the peer request budget without returning a partial list", async () => {
  let page = 0;
  const read = vi.fn(async () => {
    page++;
    return {
      branches: [`refs/heads/branch-${page}`],
      has_more: page < 9,
      next_cursor: page < 9 ? `cursor-${page}` : undefined,
      listing_revision: parent,
    };
  });

  await expect(readWorkspacePeerBranches(read)).resolves.toBeNull();
  expect(read).toHaveBeenCalledTimes(8);
});

it("negotiates once, admits only its exact versions, and bounds explicitly selected patch pages", async () => {
  const peer = new WorkspacePeerGitReader();
  const frame = vi.fn<(request: WorkspacePeerGitRead) => Promise<unknown>>()
    .mockResolvedValueOnce({ git_review: true })
    .mockResolvedValueOnce(manifest(parent, { git_metadata_only: true }))
    .mockResolvedValueOnce(manifest(leaf, { parent_version_id: parent }))
    .mockResolvedValueOnce({ version_id: leaf, path, preview: "text", page: {
      lines: [{ kind: "add", text: "selected diff" }], next_line: 1, has_more: false,
    } });

  await expect(peer.read(request(file), frame)).resolves.toBeNull();
  expect(frame).not.toHaveBeenCalled();
  await expect(peer.read(request(select), frame)).resolves.toMatchObject({ version_id: parent, git_metadata_only: true });
  await expect(peer.read(request({ ...file, version_id: parent }), frame)).resolves.toBeNull();
  await expect(peer.read(request({ ...file, action: "git_manifest", version_id: parent }), frame)).resolves.toMatchObject({ version_id: leaf });
  await expect(peer.read(request({ ...file, file_path: "other.ts" }), frame)).resolves.toBeNull();
  await expect(peer.read(request(file), frame)).resolves.toMatchObject({ version_id: leaf });
  expect(frame.mock.calls.map(([wire]) => wire)).toEqual([
    { op: "git.review.capabilities" },
    { op: "git.review", action: "git_manifest", git_scope: "branch", target: "main", limit: 100 },
    { op: "git.review", action: "git_manifest", version_id: parent, target: "main", file_path: path },
    { op: "git.review", action: "file", version_id: leaf, target: "main", file_path: path, limit: 100, offset: 0 },
  ]);
});

it("offers an older peer one probe and never sends new frame fields after rejection", async () => {
  const peer = new WorkspacePeerGitReader();
  const frame = vi.fn<(request: WorkspacePeerGitRead) => Promise<unknown>>().mockResolvedValue(null);
  await expect(peer.read(request(select), frame)).resolves.toBeNull();
  await expect(peer.read(request(select), frame)).resolves.toBeNull();
  expect(frame).toHaveBeenCalledExactlyOnceWith({ op: "git.review.capabilities" });
});

it("retries capability negotiation when another frame occupied the channel", async () => {
  const peer = new WorkspacePeerGitReader();
  const frame = vi.fn<(request: WorkspacePeerGitRead) => Promise<unknown>>()
    .mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce({ git_review: true })
    .mockResolvedValueOnce(manifest(parent, { git_metadata_only: true }));
  await expect(peer.read(request(select), frame)).resolves.toBeUndefined();
  await expect(peer.read(request(select), frame)).resolves.toMatchObject({ version_id: parent });
  expect(frame.mock.calls.map(([wire]) => wire.op)).toEqual(["git.review.capabilities", "git.review.capabilities", "git.review"]);
});

it("accepts uncommitted file capture only after the same peer returned that exact index pin", async () => {
  const peer = new WorkspacePeerGitReader();
  const status = { index_id: index, head, branch: "main", files: [] };
  const overview = { action: "index", index_side: "overview" } as const;
  const selected = { action: "index", index_side: "staged", ...status, file_path: path } as const;
  const frame = vi.fn<(request: WorkspacePeerGitRead) => Promise<unknown>>()
    .mockResolvedValueOnce({ git_review: true })
    .mockResolvedValueOnce({ kind: "index", status })
    .mockResolvedValueOnce({ kind: "index", status, staged_version_id: leaf });
  await expect(peer.read(request(selected), frame)).resolves.toBeNull();
  await expect(peer.read(request(overview), frame)).resolves.toMatchObject({ kind: "index" });
  await expect(peer.read(request({ ...selected, branch: "wrong" }), frame)).resolves.toBeNull();
  await expect(peer.read(request(selected), frame)).resolves.toMatchObject({ staged_version_id: leaf });
  expect(frame).toHaveBeenCalledTimes(3);
  const misbound = vi.fn<(request: WorkspacePeerGitRead) => Promise<unknown>>();
  await expect(new WorkspacePeerGitReader().read(request(file), misbound)).resolves.toBeNull();
  expect(misbound).not.toHaveBeenCalled();
});
