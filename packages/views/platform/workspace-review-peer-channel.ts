import { z } from "zod";
import { WorkspaceReviewPeerReads, workspaceReviewDirectoryPositionSchema, workspaceReviewHistoryOffsetSchema } from "@multica/core/api/workspace-review-peer";
import { workspaceContentRevisionSchema } from "@multica/core/api/workspace-item";
import { WORKSPACE_REVIEW_PREVIEW_LIMIT, workspacePreviewOffsetSchema } from "@multica/core/api/workspace-review-preview";
import { workspacePeerGitProbeSchema, workspacePeerGitRequestSchema } from "@multica/core/api/workspace-review-git";
import { workspaceOperationPathSchema } from "@multica/core/types/workspace-file-operation";

const encoder = new TextEncoder();
export const workspaceReviewCursorSchema = z.string().regex(/^[A-Za-z0-9_-]{1,1024}$/);
export { WORKSPACE_REVIEW_PREVIEW_LIMIT };
export const workspaceReviewRelativePathSchema = z.string().max(1024).refine((path) => {
  if (path === "") return true;
  return encoder.encode(path).length <= 1024 && !/[:\\\p{Cc}]/u.test(path) &&
    path.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
});

export const workspaceReviewSearchQuerySchema = z.string().refine((value) =>
  value.trim().length > 0 && encoder.encode(value).length <= 256 && !/[\p{Cc}\p{Cs}]/u.test(value));
export const workspaceReviewSearchPathSchema = workspaceReviewRelativePathSchema.and(workspaceOperationPathSchema);

const selectors = { limit: z.number().int().nonnegative().max(100).optional(), cursor: workspaceReviewCursorSchema.optional() };
const metadataRequestSchema = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("git.history"), ...selectors, ref: z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/).optional(), history_offset: workspaceReviewHistoryOffsetSchema.optional() }),
  z.strictObject({ op: z.literal("git.branches"), ...selectors }),
  z.strictObject({ op: z.literal("git.repositories"), ...selectors }),
  z.strictObject({ op: z.literal("directories.list"), ...selectors, path: workspaceReviewRelativePathSchema, ...workspaceReviewDirectoryPositionSchema.partial().shape }),
  z.strictObject({ op: z.literal("file.preview"), path: workspaceReviewRelativePathSchema.min(1),
    limit: z.int().min(1).max(WORKSPACE_REVIEW_PREVIEW_LIMIT), content_revision: workspaceContentRevisionSchema,
    preview_offset: workspacePreviewOffsetSchema.optional() }),
  z.strictObject({ op: z.literal("file.search"), search: z.strictObject({
    query: workspaceReviewSearchQuerySchema, paths: z.array(workspaceReviewSearchPathSchema).min(1).max(8),
  }) }),
]);
const requestSchema = z.union([metadataRequestSchema, workspacePeerGitProbeSchema, workspacePeerGitRequestSchema]);
type MetadataRequest = z.input<typeof requestSchema>;

export class WorkspaceReviewPeerChannel {
  private readonly channel: RTCDataChannel;
  private readonly reads: WorkspaceReviewPeerReads;

  constructor(peer: RTCPeerConnection, private readonly events: {
    readonly open: () => void;
    readonly close: () => void;
    readonly transportClosed: () => void;
  }) {
    const channel = peer.createDataChannel("workspace-review-v1", { id: 2, negotiated: true, ordered: true });
    this.channel = channel;
    this.reads = new WorkspaceReviewPeerReads((frame) => channel.send(frame), events.close, events.transportClosed);
    channel.addEventListener("open", events.open);
    channel.addEventListener("message", this.message);
    channel.addEventListener("close", events.transportClosed);
    channel.addEventListener("error", events.transportClosed);
  }

  get ready() { return this.channel.readyState === "open"; }
  get busy() { return this.reads.busy; }
  enableReadCancellation() { this.reads.enableReadCancellation(); }
  enableParallelReads() { this.reads.enableParallelReads(); }

  dispose() {
    this.channel.removeEventListener("open", this.events.open);
    this.channel.removeEventListener("message", this.message);
    this.channel.removeEventListener("close", this.events.transportClosed);
    this.channel.removeEventListener("error", this.events.transportClosed);
    this.reads.dispose();
    this.channel.close();
  }

  async read(request: MetadataRequest, signal?: AbortSignal): Promise<unknown> {
    signal?.throwIfAborted();
    if (!this.ready) return undefined;
    const parsed = requestSchema.safeParse(request);
    return parsed.success ? this.reads.read(parsed.data, signal) : undefined;
  }

  private readonly message = (event: MessageEvent<unknown>) => this.reads.receive(event.data);
}
