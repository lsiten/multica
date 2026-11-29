import { z } from "zod";
import { localReviewEventSchema, localReviewBranchesSchema } from "./local-review";
import { selectedMergeResultSchema, type SelectedMergeResult } from "./local-review-selection";
import { isLocalIndexAction, isLocalIndexMutation, parseLocalIndexResponse, type LocalIndexView, type LocalIndexResult } from "./local-review-index";
import { workspaceFileOperationSchema, parseWorkspaceFileOperationResult, parseWorkspaceTrashPage, type WorkspaceTrashPage, type WorkspaceFileOperationResult } from "./workspace-file-operation";

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const count = z.number().int().nonnegative().safe();
const blob = z.object({ id: digest, size: count });
const preview = z.enum(["text", "binary", "too_large", "uncached", "unsupported"]).catch("unsupported");
export const pagedReviewCapabilitySchema = z.object({ local_review_paging_supported: z.boolean().optional().catch(false) });
export const reviewScopeSchema = z.enum(["run", "directory", "version", "checkout"]);

export function isPagedReviewDecision(action: string): boolean {
  return ["file_operation", "submit", "approve", "request_changes", "merge", "merge_selected"].includes(action) || isLocalIndexMutation(action);
}

export const pagedReviewRequestSchema = z.object({
  task_id: z.string().default(""), project_resource_id: z.string().min(1).optional(),
  scope: reviewScopeSchema.optional(),
  workspace_id: z.string().min(1), runtime_id: z.string().optional(),
  path: z.string().min(1).max(4096), target: z.string().max(250).default(""),
  action: z.enum(["git_history", "git_manifest", "branches", "workspace_trash", "file_operation", "merge_selected", "index", "stage", "unstage", "commit", "repositories", "versions", "manifest", "files", "file", "context", "content", "workspace_files", "file_content", "commits", "lease", "submit", "approve", "request_changes", "merge"]).default("manifest"),
  git_scope: z.enum(["branch", "commit"]).optional(),
  git_metadata_only: z.boolean().optional(),
  commit_sha: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/).optional(),
  file_operation: workspaceFileOperationSchema.optional(),
  index_id: digest.optional(), index_side: z.enum(["overview", "staged", "unstaged"]).optional(),
  head: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/).optional(), branch: z.string().max(250).optional(),
  paths: z.array(z.string().min(1).max(4096)).max(10000).optional(), message: z.string().max(8000).optional(),
  version_id: digest.optional(), file_path: z.string().min(1).max(4096).optional(), relative_path: z.string().max(4096).optional(),
  file_id: z.string().uuid().optional(),
  recursive: z.boolean().optional(),
  side: z.enum(["old", "new"]).default("new"),
  offset: count.default(0), limit: count.min(1).max(65536).default(100),
  snapshot_id: digest.optional(), command_id: z.string().min(1).max(128).optional(),
  comment: z.string().max(8000).optional(),
}).superRefine((request, context) => {
  if (!!request.task_id === !!request.project_resource_id) context.addIssue({ code: "custom", message: "Exactly one run or project directory is required" });
  if (request.scope === "run" && !request.task_id) context.addIssue({ code: "custom", message: "Run scope requires a task" });
  if (request.scope === "directory" && !request.project_resource_id) context.addIssue({ code: "custom", message: "Directory scope requires a project resource" });
  if (request.scope === "version" && !request.version_id) context.addIssue({ code: "custom", message: "Version scope requires a review version" });
  const checkoutReads = ["git_history", "branches", "repositories", "git_manifest", "index", "files", "file", "context", "content", "commits", "lease"];
  if (request.scope === "checkout" && !checkoutReads.includes(request.action)) context.addIssue({ code: "custom", message: "Checkout scope is read-only" });
  if (request.index_side && (request.action !== "index" || request.scope !== "checkout")) context.addIssue({ code: "custom", message: "Index side requires a checkout index read" });
  if (request.index_side && request.file_path && (request.index_side === "overview" || !request.index_id || !request.head || !request.branch)) {
    context.addIssue({ code: "custom", message: "Selected file snapshot requires its checkout index, HEAD and branch" });
  }
  if (request.scope === "checkout" && request.action === "git_manifest" && request.git_scope === "branch" && !request.target.trim()) context.addIssue({ code: "custom", message: "Target branch required" });
  if (request.action === "git_history" && (request.scope !== "checkout" || request.limit > 100)) context.addIssue({ code: "custom", message: "Checkout history page required" });
  if (request.git_metadata_only && request.action !== "git_manifest") context.addIssue({ code: "custom", message: "Git metadata requires a checkout comparison" });
  if (request.action === "git_manifest") {
    const initial = !request.version_id && !request.file_path && (request.git_scope === "branch" && !!request.target.trim() ||
      request.git_scope === "commit" && !!request.commit_sha);
    const selected = !!request.version_id && !!request.file_path && request.offset === 0 && !request.git_scope && !request.commit_sha && !request.git_metadata_only;
    if (request.scope !== "checkout" || (!initial && !selected)) context.addIssue({ code: "custom", message: "Git comparison identity required" });
  }
  const projectFileOperation = request.project_resource_id && (request.action === "file_operation" || request.action === "workspace_trash");
  if (projectFileOperation) {
    if (request.scope !== "directory" || !request.runtime_id) context.addIssue({ code: "custom", message: "Project file operations require a directory scope and runtime" });
    const operation = request.file_operation;
    if ((operation?.kind === "move" || operation?.kind === "trash") && !operation.expected_file_id) {
      context.addIssue({ code: "custom", message: "Project file operations require a selected file identity" });
    }
  } else if (request.project_resource_id && !(request.scope === "checkout" && checkoutReads.includes(request.action)) && !["workspace_files", "file_content", "index", "lease"].includes(request.action)) {
    context.addIssue({ code: "custom", message: "Action is unavailable for a project directory" });
  }
  if (request.scope !== "checkout" && !(request.action === "git_manifest" && request.git_scope === "commit") && !["branches", "workspace_trash", "file_operation", "index", "repositories", "versions", "workspace_files", "file_content"].includes(request.action) && !request.target.trim()) context.addIssue({ code: "custom", message: "Target branch required" });
  if (!["git_history", "branches", "git_manifest", "workspace_trash", "file_operation", "index", "manifest", "repositories", "versions", "workspace_files", "file_content"].includes(request.action) && !request.version_id) context.addIssue({ code: "custom", message: "Review version required" });
  if (request.action === "file_operation" && (!request.file_operation || !request.command_id)) context.addIssue({ code: "custom", message: "File operation and operation identity required" });
  if (request.action === "workspace_trash" && request.limit > 100) context.addIssue({ code: "custom", message: "Trash page limit exceeded" });
  if ((request.action === "file" || request.action === "context" || request.action === "content") && !request.file_path) context.addIssue({ code: "custom", message: "Review file required" });
  if (request.action === "file_content" && !request.relative_path && !request.file_id) context.addIssue({ code: "custom", message: "Workspace file required" });
  if (!["content", "file_content"].includes(request.action) && request.limit > 500) context.addIssue({ code: "custom", message: "Review page limit exceeded" });
  if (request.action !== "file_operation" && isPagedReviewDecision(request.action) && (!request.command_id || request.snapshot_id !== request.version_id)) context.addIssue({ code: "custom", message: "Matching reviewed version and operation identity required" });
  if (isLocalIndexMutation(request.action)) {
    if ((request.paths?.length ?? 0) > 1000) context.addIssue({ code: "custom", message: "Index selection limit exceeded" });
    if (!request.index_id || !request.head || !request.branch) context.addIssue({ code: "custom", message: "Reviewed index identity required" });
    if (request.action === "commit" ? !request.message?.trim() : !request.paths?.length) context.addIssue({ code: "custom", message: "Selected files or commit message required" });
  }
  if (request.action === "merge_selected" && (!request.paths?.length || !request.message?.trim() || new Set(request.paths).size !== request.paths.length)) context.addIssue({ code: "custom", message: "Unique selected files and message required" });
});

export const reviewVersionFileSchema = z.object({
  path: z.string(), old_path: z.string().optional(), status: z.string(),
  old_mode: z.string().optional(), new_mode: z.string().optional(),
  old: blob.optional(), new: blob.optional(), old_oid: z.string().optional(), new_oid: z.string().optional(),
  old_cached: z.boolean().optional(), new_cached: z.boolean().optional(),
  preview, additions: count, deletions: count,
});
export const reviewVersionHeaderSchema = z.object({
  repository: z.string(), branch: z.string(), target: z.string(),
  head: z.string(), target_head: z.string(), base: z.string(), dirty: z.boolean(), committed: z.boolean(), commit_only: z.boolean().optional(),
});
export const reviewManifestSchema = z.object({
  version_id: digest, parent_version_id: digest.optional(), git_metadata_only: z.literal(true).optional(), runtime_id: z.string().optional(), header: reviewVersionHeaderSchema,
  page: z.object({
    files: z.array(reviewVersionFileSchema).max(200), total_files: count, next_offset: count, has_more: z.boolean(),
    additions: count, deletions: count,
  }),
  review: z.object({
    snapshot_id: digest, state: z.enum(["draft", "open", "approved", "changes_requested", "merged"]).catch("draft"),
    comment: z.string(), merged_commit: z.string(), events: z.array(localReviewEventSchema).optional().default([]),
  }),
});
export const reviewFilePageSchema = z.object({
  version_id: digest, runtime_id: z.string().optional(), path: z.string(), preview, reason: z.string().optional(),
  page: z.object({
    lines: z.array(z.object({
      text: z.string().max(65536), kind: z.enum(["meta", "context", "add", "remove"]).catch("meta"),
      old_line: count.optional(), new_line: count.optional(),
      context_old_start: count.optional(), context_new_start: count.optional(), context_lines: count.optional(),
    })).max(500),
    next_line: count, has_more: z.boolean(),
  }).optional(),
});

export type PagedReviewInput = z.input<typeof pagedReviewRequestSchema>;
export const reviewRepositoriesSchema = z.object({ repositories: z.array(z.string()).max(1000), runtime_id: z.string().optional() });
export const gitHistorySchema = z.object({ head: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/).optional(), commits: z.array(z.object({ sha: z.string(), subject: z.string() })).max(100), next_offset: count, has_more: z.boolean() });
export type GitHistoryPage = z.infer<typeof gitHistorySchema>;
export const reviewCommitsSchema = z.object({ version_id: digest, runtime_id: z.string().optional(), commits: z.array(z.object({ sha: z.string(), subject: z.string() })).max(100), next_offset: count, has_more: z.boolean() });
export const reviewVersionsSchema = z.object({ versions: z.array(z.object({ version_id: digest, header: reviewVersionHeaderSchema, updated_at: z.string().datetime() })).max(500) });
export const reviewContentSchema = z.object({
  version_id: digest, runtime_id: z.string().optional(), path: z.string(), side: z.enum(["old", "new"]),
  content: z.object({ text: z.string().max(262144), encoding: z.enum(["utf8", "hex"]), offset: count, next_offset: count, size: count, has_more: z.boolean() }),
});
export const workspaceFileListSchema = z.object({
	file_operations_supported: z.boolean().optional().catch(false).default(false),
  file_operation_identity_supported: z.boolean().optional().catch(false),
  file_edit_identity_supported: z.boolean().optional().catch(false),
  directory_id: digest.optional(),
  directory_revision: count.optional(),
  listing_revision: digest.optional(),
  path: z.string(),
  entries: z.array(z.object({
    path: z.string(), size: count, directory: z.boolean(), file_id: z.string().uuid().optional(),
    modified_at_ms: z.int().optional().catch(undefined),
  })).max(5000),
  truncated: z.boolean().default(false),
  recursive: z.boolean().optional(), next_offset: count.optional(), has_more: z.boolean().optional(),
});
export const workspaceFileContentSchema = z.object({
  file_id: z.string().uuid().optional(), directory_id: digest.optional(),
  directory_revision: count.optional(), file_identity_ambiguous: z.boolean().optional().catch(true),
  content_revision: digest.optional(),
  path: z.string(),
  content: z.object({ text: z.string().max(262144), encoding: z.literal("utf8"), offset: count, next_offset: count, size: count, has_more: z.boolean() }),
});
export const reviewLeaseSchema = z.object({ version_id: digest, runtime_id: z.string().optional(), expires_at: z.string().datetime() });
export type PagedReviewRequest = z.infer<typeof pagedReviewRequestSchema>;
export type ReviewManifest = z.infer<typeof reviewManifestSchema>;
export type ReviewVersionIdentity = Pick<ReviewManifest, "version_id"> & { readonly header: Pick<ReviewManifest["header"], "target"> };
export type ReviewFilePage = z.infer<typeof reviewFilePageSchema>;
export type PagedReviewResponse = GitHistoryPage | z.infer<typeof localReviewBranchesSchema> | WorkspaceTrashPage | WorkspaceFileOperationResult | SelectedMergeResult | LocalIndexView | LocalIndexResult | ReviewManifest | ReviewFilePage | z.infer<typeof reviewRepositoriesSchema> | z.infer<typeof reviewVersionsSchema> | z.infer<typeof reviewCommitsSchema> | z.infer<typeof reviewContentSchema> | z.infer<typeof workspaceFileListSchema> | z.infer<typeof workspaceFileContentSchema> | z.infer<typeof reviewLeaseSchema>;

export function parsePagedReviewResponse(request: PagedReviewRequest, raw: unknown): PagedReviewResponse {
  if (request.action === "git_history") {
    const page = gitHistorySchema.parse(raw);
    if (page.next_offset !== request.offset + page.commits.length || (page.has_more && !page.commits.length)) throw new Error("Invalid Git history pagination");
    if (request.head && page.head !== request.head) throw new Error("Git history snapshot mismatch");
    return page;
  }
  if (request.action === "branches") return localReviewBranchesSchema.parse(raw);
  if (request.action === "workspace_trash") return parseWorkspaceTrashPage(request, raw);
  if (request.action === "file_operation") return parseWorkspaceFileOperationResult(request, raw);
  if (request.action === "merge_selected") {
    const result = selectedMergeResultSchema.parse(raw);
    if (result.version_id !== request.version_id || result.target !== request.target || JSON.stringify([...result.paths].sort()) !== JSON.stringify([...(request.paths ?? [])].sort()) || (request.runtime_id && result.runtime_id && request.runtime_id !== result.runtime_id)) throw new Error("Selected merge identity mismatch");
    return result;
  }
  if (isLocalIndexAction(request.action)) return parseLocalIndexResponse(request, raw);
  if (request.action === "lease") {
    const result = reviewLeaseSchema.parse(raw);
    if (result.version_id !== request.version_id || (result.runtime_id && request.runtime_id && result.runtime_id !== request.runtime_id)) throw new Error("Review lease identity mismatch");
    return result;
  }
  if (request.action === "content") {
    const result = reviewContentSchema.parse(raw);
    const content = result.content;
    const bytes = content.next_offset - content.offset;
    if (result.version_id !== request.version_id || result.path !== request.file_path || result.side !== request.side) throw new Error("Review content identity mismatch");
    if (content.offset !== request.offset || bytes < 0 || bytes > request.limit + 3 || content.next_offset > content.size || content.has_more !== (content.next_offset < content.size) || (content.has_more && bytes === 0)) throw new Error("Invalid review content pagination");
    if (content.encoding === "utf8" && new TextEncoder().encode(content.text).length !== bytes) throw new Error("Review content byte count mismatch");
    if (content.encoding === "hex" && (!/^[0-9a-f\s]*$/.test(content.text) || content.text.replace(/\s/g, "").length !== bytes * 2)) throw new Error("Invalid hexadecimal review content");
    return result;
  }
  if (request.action === "workspace_files") {
    const result = workspaceFileListSchema.parse(raw);
    if (result.path !== request.path) throw new Error("Workspace file list identity mismatch");
    if (request.snapshot_id && request.snapshot_id !== result.listing_revision) throw new Error("Directory changed. Refresh to continue.");
    if (result.recursive === false && (result.entries.length > request.limit || result.next_offset === undefined || result.has_more === undefined || result.next_offset - request.offset < result.entries.length || (result.has_more && (result.entries.length === 0 || result.next_offset <= request.offset)))) throw new Error("Invalid workspace directory pagination");
    return result;
  }
  if (request.action === "file_content") {
    const result = workspaceFileContentSchema.parse(raw);
    if (request.file_id ? result.file_id !== request.file_id : result.path !== request.relative_path) throw new Error("Workspace file identity mismatch");
    if (request.snapshot_id && result.content_revision !== request.snapshot_id) throw new Error("Workspace file revision mismatch");
    const content = result.content;
    const bytes = content.next_offset - content.offset;
    if (content.offset !== request.offset || bytes < 0 || bytes > request.limit + 3 || content.next_offset > content.size || content.has_more !== (content.next_offset < content.size) || (content.has_more && bytes === 0)) throw new Error("Invalid workspace file pagination");
    if (new TextEncoder().encode(content.text).length !== bytes) throw new Error("Workspace file byte count mismatch");
    return result;
  }
  if (request.action === "repositories") return reviewRepositoriesSchema.parse(raw);
  if (request.action === "versions") return reviewVersionsSchema.parse(raw);
  if (request.action === "commits") {
    const result = reviewCommitsSchema.parse(raw);
    if (result.version_id !== request.version_id || result.next_offset !== request.offset + result.commits.length || (result.has_more && result.commits.length === 0)) throw new Error("Invalid review commit pagination");
    return result;
  }
  const response = request.action === "file" || request.action === "context" ? reviewFilePageSchema.parse(raw) : reviewManifestSchema.parse(raw);
  const selectedGitFile = request.action === "git_manifest" && !!request.version_id;
  if (request.version_id && !selectedGitFile && response.version_id !== request.version_id) throw new Error("Review version mismatch");
  if (request.runtime_id && response.runtime_id && request.runtime_id !== response.runtime_id) throw new Error("Review runtime mismatch");
  if ("header" in response) {
    if (request.action === "git_manifest" && (!response.header.committed || response.header.dirty || response.header.repository !== request.path || (request.git_scope === "commit" && (!response.header.commit_only || response.header.head !== request.commit_sha)))) throw new Error("Git comparison identity mismatch");
    if (selectedGitFile ? response.parent_version_id !== request.version_id || response.page.total_files !== 1 || response.page.files[0]?.path !== request.file_path
      : response.parent_version_id !== undefined) throw new Error("Git comparison file identity mismatch");
    if (response.git_metadata_only && !request.git_metadata_only) throw new Error("Unexpected Git comparison metadata receipt");
    const page = response.page;
    const offset = isPagedReviewDecision(request.action) ? 0 : request.offset;
    if ((!(request.action === "git_manifest" && request.git_scope === "commit") && response.header.target !== request.target) || response.review.snapshot_id !== response.version_id) throw new Error("Review identity mismatch");
    if (page.next_offset !== offset + page.files.length || page.next_offset > page.total_files || page.has_more !== (page.next_offset < page.total_files)) throw new Error("Invalid review file pagination");
  } else {
    if (response.path !== request.file_path) throw new Error("Review file mismatch");
    if (response.preview === "text" && !response.page) throw new Error("Review patch page missing");
    if (response.page && (response.page.next_line !== request.offset + response.page.lines.length || (response.page.has_more && response.page.next_line <= request.offset))) throw new Error("Invalid review patch pagination");
  }
  return response;
}
