import { z } from "zod";
import { WorkspaceReviewPeerReads, workspaceReviewDirectoryPositionSchema, workspaceReviewHistoryOffsetSchema } from "@multica/core/api/workspace-review-peer";
import { workspaceContentRevisionSchema } from "@multica/core/api/workspace-item";
import { WORKSPACE_REVIEW_PREVIEW_LIMIT, workspacePreviewOffsetSchema } from "@multica/core/api/workspace-review-preview";
import { workspacePeerGitProbeSchema, workspacePeerGitRequestSchema } from "@multica/core/api/workspace-review-git";
import type { NativePeerConnection } from "./native-workspace-rtc";

const encoder = new TextEncoder();
export const workspacePeerPreviewLimit = WORKSPACE_REVIEW_PREVIEW_LIMIT;
export const workspacePeerCursorSchema = z.string().regex(/^[A-Za-z0-9_-]{1,1024}$/);
export const workspacePeerPathSchema = z.string().max(1024).refine((path) =>
  !path || (encoder.encode(path).length <= 1024 && !/[:\\\p{Cc}]/u.test(path) &&
    path.split("/").every((part) => part && part !== "." && part !== "..")),
);

const page = { limit: z.int().min(1).max(100), cursor: workspacePeerCursorSchema.optional() };
const workspaceReadSchema = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("directories.list"), ...page, path: workspacePeerPathSchema, ...workspaceReviewDirectoryPositionSchema.partial().shape }),
  z.strictObject({
    op: z.literal("git.history"), ...page,
    ref: z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/).optional(), history_offset: workspaceReviewHistoryOffsetSchema.optional(),
  }),
  z.strictObject({ op: z.literal("git.branches"), ...page }),
  z.strictObject({
    op: z.literal("file.preview"), path: workspacePeerPathSchema.min(1),
    limit: z.int().min(1).max(workspacePeerPreviewLimit), content_revision: workspaceContentRevisionSchema,
    preview_offset: workspacePreviewOffsetSchema.optional(),
  }),
]);
const requestSchema = z.union([workspaceReadSchema, workspacePeerGitProbeSchema, workspacePeerGitRequestSchema]);
type ReadRequest = z.input<typeof requestSchema>;

export function assertWorkspaceReadActive(signal: AbortSignal | undefined) {
  if (signal?.aborted) throw signal.reason ?? new DOMException("The workspace read was canceled", "AbortError");
}

export class WorkspaceReviewChannel {
  private readonly channel: ReturnType<NativePeerConnection["createDataChannel"]>;
  private readonly reads: WorkspaceReviewPeerReads;

  constructor(peer: NativePeerConnection, private readonly events: {
    readonly open: () => void;
    readonly close: () => void;
    readonly transportClosed: () => void;
  }) {
    this.channel = peer.createDataChannel("workspace-review-v1", { id: 2, negotiated: true, ordered: true });
    this.reads = new WorkspaceReviewPeerReads((frame) => this.channel.send(frame), events.close, events.transportClosed);
    this.channel.addEventListener("open", events.open);
    this.channel.addEventListener("message", this.receive);
    this.channel.addEventListener("close", events.transportClosed);
    this.channel.addEventListener("error", events.transportClosed);
  }

  get open() { return this.channel.readyState === "open"; }
  get busy() { return this.reads.busy; }
  enableReadCancellation() { this.reads.enableReadCancellation(); }
  enableParallelReads() { this.reads.enableParallelReads(); }

  dispose() {
    this.channel.removeEventListener("open", this.events.open);
    this.channel.removeEventListener("message", this.receive);
    this.channel.removeEventListener("close", this.events.transportClosed);
    this.channel.removeEventListener("error", this.events.transportClosed);
    this.reads.dispose();
    this.channel.close();
  }

  async read(request: ReadRequest, signal?: AbortSignal): Promise<unknown> {
    assertWorkspaceReadActive(signal);
    if (!this.open) return undefined;
    const parsed = requestSchema.safeParse(request);
    return parsed.success ? this.reads.read(parsed.data, signal) : undefined;
  }

  private readonly receive = ({ data }: { readonly data: unknown }) => this.reads.receive(data);
}
