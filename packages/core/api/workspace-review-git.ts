import { z } from "zod";
import { parsePagedReviewResponse, type PagedReviewRequest, type PagedReviewResponse } from "../types/local-review-pages";
import { workspaceGitGrantSchema, type WorkspacePeerGitGrants } from "./workspace-review-git-grants";
export { WorkspacePeerGitGrants } from "./workspace-review-git-grants";

const encoder = new TextEncoder();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const oid = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const historyChangedSchema = z.strictObject({ git_history_changed: z.literal(true) });

export function assertWorkspaceReviewGitHistoryCurrent(result: unknown): void {
  if (historyChangedSchema.safeParse(result).success) throw new Error("Git history changed. Reload history to continue.");
}

const cleanText = (max: number) => z.string().max(max).refine((value) => encoder.encode(value).length <= max && !/\p{Cc}/u.test(value));
const target = cleanText(250).refine((value) => !value.startsWith("-"));
const filePath = cleanText(3072).refine((path) =>
  path !== "" && !/[\\:]/.test(path) && path.split("/").every((part) => part !== "" && part !== "." && part !== ".."),
);
const position = {
  offset: z.int().nonnegative().max(0x7fffffff).optional(),
  limit: z.int().min(1).max(100).optional(),
};
const operation = { op: z.literal("git.review") };
const portableGrant = { git_grant: workspaceGitGrantSchema.optional() };

export const workspacePeerGitProbeSchema = z.strictObject({ op: z.literal("git.review.capabilities") });
export const workspacePeerGitRequestSchema = z.union([
  z.strictObject({
    ...operation, action: z.literal("git_manifest"), git_scope: z.enum(["branch", "commit"]),
    commit_sha: oid.optional(), target: target.optional(), limit: position.limit,
  }).refine((request) => request.git_scope === "branch"
    ? !!request.target?.trim() && request.commit_sha === undefined
    : !!request.commit_sha && request.target === undefined),
  z.strictObject({ ...operation, action: z.literal("git_manifest"), version_id: digest, file_path: filePath, target, ...portableGrant }),
  z.strictObject({ ...operation, action: z.literal("files"), version_id: digest, target, ...position, ...portableGrant }),
  z.strictObject({ ...operation, action: z.enum(["file", "context"]), version_id: digest, file_path: filePath, target, ...position, ...portableGrant }),
  z.strictObject({ ...operation, action: z.literal("index"), index_side: z.literal("overview") }),
  z.strictObject({
    ...operation, action: z.literal("index"), index_side: z.enum(["staged", "unstaged"]),
    index_id: digest, head: oid, branch: cleanText(250).min(1), file_path: filePath, ...portableGrant,
  }),
]);

type GitRequest = z.infer<typeof workspacePeerGitRequestSchema>;
export type WorkspacePeerGitRead = GitRequest | z.infer<typeof workspacePeerGitProbeSchema>;

const referencePage = z.object({
  has_more: z.boolean(),
  next_cursor: z.string().regex(/^[A-Za-z0-9_-]{1,1024}$/).optional(),
  listing_revision: digest.optional(),
});
const branchPage = referencePage.extend({ branches: z.array(z.string().min(1)).max(100) })
  .transform(({ branches, ...page }) => ({ ...page, items: branches }));
const repositoryPath = cleanText(1024).refine((path) =>
  path === "" || (!/[:\\]/.test(path) && path.split("/").every((part) => part !== "" && part !== "." && part !== "..")),
);
const repositoryPage = referencePage.extend({ repositories: z.array(repositoryPath).max(100) })
  .transform(({ repositories, ...page }) => ({ ...page, items: repositories }));
const maxReferencePeerPages = 8;
type ReferencePage = z.infer<typeof branchPage>;
type ReferenceRequest<Operation extends string> = {
  readonly op: Operation;
  readonly limit: number;
  readonly cursor?: string;
};

export async function readWorkspacePeerBranches(
  read: (request: ReferenceRequest<"git.branches">) => Promise<unknown>,
) {
  const branches = await readReferencePages(
    (cursor) => read({ op: "git.branches", limit: 100, cursor }),
    (value) => branchPage.safeParse(value).data,
  );
  return branches ? { branches } : branches;
}

export function readWorkspacePeerRepositories(
  read: (request: ReferenceRequest<"git.repositories">) => Promise<unknown>,
) {
  return readReferencePages(
    (cursor) => read({ op: "git.repositories", limit: 100, cursor }),
    (value) => repositoryPage.safeParse(value).data,
  );
}

async function readReferencePages(
  readPage: (cursor?: string) => Promise<unknown>,
  parse: (value: unknown) => ReferencePage | undefined,
) {
  const items = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  let revision: string | undefined;
  for (let index = 0; index < maxReferencePeerPages; index++) {
    const raw = await readPage(cursor);
    if (raw === undefined) return undefined;
    const page = parse(raw);
    if (!page || page.has_more !== !!page.next_cursor ||
      (revision && (revision !== page.listing_revision || !page.items.length))) return null;
    for (const item of page.items) {
      if (items.has(item)) return null;
      items.add(item);
    }
    cursor = page.next_cursor;
    if (!cursor) return [...items];
    if (!page.listing_revision || !page.items.length || cursors.has(cursor)) return null;
    revision = page.listing_revision;
    cursors.add(cursor);
  }
  return null;
}

const probeResponseSchema = z.strictObject({ git_review: z.literal(true) });
const maxVersions = 32;
type PeerVersion = {
  readonly target: string;
  readonly path?: string;
};
type IndexPin = {
  readonly index_id?: string;
  readonly head?: string;
  readonly branch?: string;
};

function matchesIndexPin(a: IndexPin, b?: IndexPin) {
  return !!b && a.index_id === b.index_id && a.head === b.head && a.branch === b.branch;
}

function versionSubject(id: string, target: string, path?: string) {
  return path ? ["file", id, target, path] : ["comparison", id, target];
}

export class WorkspacePeerGitReader {
  private supported?: boolean;
  private index?: IndexPin;
  private readonly versions = new Map<string, PeerVersion>();

  constructor(private readonly portable?: { readonly cache: WorkspacePeerGitGrants; readonly scope: string }) {}

  async read(
    request: PagedReviewRequest,
    readFrame: (wire: WorkspacePeerGitRead) => Promise<unknown>,
  ): Promise<PagedReviewResponse | null | undefined> {
    if (this.supported === false) return null;
    const wire = workspacePeerGitRequestSchema.safeParse(this.project(request));
    if (!wire.success) return null;
    if (this.supported === undefined) {
      const probe = await readFrame({ op: "git.review.capabilities" });
      if (probe === undefined) return undefined;
      this.supported = probeResponseSchema.safeParse(probe).success;
    }
    if (!this.supported) return null;
    const raw = await readFrame(wire.data);
    if (raw === undefined) return undefined;
    if (!raw) return null;
    try {
      return this.accept(request, wire.data, raw);
    } catch {
      return null;
    }
  }

  private project(request: PagedReviewRequest): GitRequest | null {
    if (request.scope !== "checkout") return null;
    const { action, target, version_id, file_path, index_side } = request;
    const op = "git.review";
    const limit = Math.min(request.limit, 100);
    if (action === "index") {
      if (index_side === "overview" && request.offset === 0 && !file_path) return { op, action, index_side };
      const { index_id, head, branch } = request;
      if (!file_path || !index_id || !head || !branch || request.offset !== 0 ||
          (index_side !== "staged" && index_side !== "unstaged")) return null;
      if (matchesIndexPin(request, this.index)) return { op, action, index_side, index_id, head, branch, file_path };
      const grant = this.savedGrant(["index", index_id, head, branch]);
      return grant ? { op, action, index_side, index_id, head, branch, file_path, git_grant: grant } : null;
    }
    if (action === "git_manifest" && !version_id && request.offset === 0 && request.git_metadata_only === true && request.git_scope) {
      return request.git_scope === "branch"
        ? { op, action, git_scope: "branch", target, limit }
        : { op, action, git_scope: "commit", commit_sha: request.commit_sha, limit };
    }
    if (!version_id) return null;
    const pinned = this.versions.get(version_id);
    if (action === "git_manifest" || action === "files") {
      const grant = pinned?.target === target && !pinned.path ? undefined : this.savedGrant(versionSubject(version_id, target));
      if (!grant && (!pinned || pinned.target !== target || pinned.path)) return null;
      if (action === "git_manifest" && request.offset === 0 && file_path) return { op, action, version_id, file_path, target, git_grant: grant };
      if (action === "files") return { op, action, version_id, target, offset: request.offset, limit, git_grant: grant };
    }
    if ((action === "file" || action === "context") && file_path) {
      const locallyPinned = pinned?.target === target && pinned.path === file_path;
      const grant = locallyPinned ? undefined : this.savedGrant(versionSubject(version_id, target, file_path));
      if (locallyPinned || grant) return { op, action, version_id, file_path, target, offset: request.offset, limit, git_grant: grant };
    }
    return null;
  }

  private accept(request: PagedReviewRequest, wire: GitRequest, raw: unknown) {
    const result = parsePagedReviewResponse(request, raw);
    const limit = "limit" in wire ? wire.limit ?? 100 : 100;
    if ("header" in result) {
      if (result.header.repository !== request.path || result.page.files.length > limit) return null;
      if (request.action === "git_manifest") {
        if (!request.version_id && result.git_metadata_only !== true) return null;
        this.remember(result.version_id, { target: result.header.target, path: request.file_path });
        this.rememberGrant(versionSubject(result.version_id, result.header.target, request.file_path), raw);
      }
    } else if ("kind" in result && result.kind === "index") {
      if (result.version_id) return null;
      if (request.index_side === "overview") {
        if (result.staged_version_id || result.unstaged_version_id) return null;
        const { index_id, head, branch } = result.status;
        this.index = { index_id, head, branch };
        if (index_id && head && branch) this.rememberGrant(["index", index_id, head, branch], raw);
      } else if (request.file_path) {
        const staged = request.index_side === "staged";
        const version = staged ? result.staged_version_id : result.unstaged_version_id;
        if (staged ? result.unstaged_version_id : result.staged_version_id) return null;
        if (version) {
          this.remember(version, { target: result.status.branch, path: request.file_path });
          this.rememberGrant(versionSubject(version, result.status.branch, request.file_path), raw);
        }
      }
    } else if ("preview" in result && "path" in result) {
      if (result.page && result.page.lines.length > limit) return null;
    }
    return result;
  }

  private savedGrant(subject: readonly string[]) {
    return this.portable?.cache.read(this.portable.scope, subject);
  }

  private rememberGrant(subject: readonly string[], raw: unknown) {
    this.portable?.cache.remember(this.portable.scope, subject, raw);
  }

  private remember(id: string, version: PeerVersion) {
    this.versions.delete(id);
    if (this.versions.size >= maxVersions) {
      const oldest = this.versions.keys().next();
      if (!oldest.done) this.versions.delete(oldest.value);
    }
    this.versions.set(id, version);
  }
}
