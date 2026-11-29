import { WorkspaceReviewReadAttempt } from "@multica/core/api/workspace-review-peer";
import { z } from "zod";
import { workspaceContentRevisionSchema } from "@multica/core/api/workspace-item";
import { workspaceReviewSearchPathSchema, workspaceReviewSearchQuerySchema } from "../../platform/workspace-review-peer-channel";
import { connectWorkspaceReviewPeer, type WorkspaceReviewPeerScope } from "../../platform/workspace-review-peers";
import type { ContentSearchMatch, ContentSearchResults, SearchFile } from "./workspace-content-search";

const searchMatch = z.object({
  line: z.int().positive().max(65536),
  offset: z.int().nonnegative().max(65536),
  snippet: z.string().max(1000),
  snippet_offset: z.int().nonnegative(),
  match_length: z.int().positive(),
  window_offset: z.int().nonnegative().max(65535),
  column: z.int().positive().max(65536),
}).refine((match) => match.snippet_offset + match.match_length <= match.snippet.length);
const searchFile = z.object({
  path: workspaceReviewSearchPathSchema,
  failed: z.boolean(),
  truncated: z.boolean(),
  content_revision: workspaceContentRevisionSchema.optional(),
  matches: z.array(searchMatch).max(3),
}).refine((file) => file.failed
  ? !file.truncated && file.matches.length === 0
  : file.matches.length === 0 || !!file.content_revision);
const searchReply = z.object({ files: z.array(searchFile).min(1).max(8) });

export async function readPeerWorkspaceContent(options: {
  readonly scope: WorkspaceReviewPeerScope;
  readonly term: string;
  readonly files: readonly SearchFile[];
}, signal: AbortSignal): Promise<ContentSearchResults> {
  const { files, scope, term } = options;
  if (!files.length) return { matches: [], failedFiles: [], scannedFiles: 0, truncatedFiles: [] };
  const query = workspaceReviewSearchQuerySchema.parse(term);
  const connected = await connectWorkspaceReviewPeer(scope, signal);
  if (!connected) throw new Error("Workspace search peer is unavailable");
  const attempt = new WorkspaceReviewReadAttempt(connected, () => connectWorkspaceReviewPeer(scope, signal));
  const matches: ContentSearchMatch[] = [];
  const failedFiles: string[] = [];
  const truncatedFiles: string[] = [];
  let scannedFiles = 0;
  const utf8 = new TextEncoder();
  let batch: readonly SearchFile[] = [];
  const read = async (items: readonly SearchFile[]) => {
    const paths = items.map(({ path }) => path);
    const request = { op: "file.search", search: { query, paths } } as const;
    const reply = searchReply.safeParse(await attempt.read((peer) => peer.read(request, signal)));
    signal.throwIfAborted();
    if (!reply.success || reply.data.files.length !== paths.length ||
        reply.data.files.some((item, index) => item.path !== paths[index])) {
      throw new Error("Workspace search returned an invalid response");
    }
    for (const [index, file] of reply.data.files.entries()) {
      if (file.failed) {
        failedFiles.push(file.path);
        continue;
      }
      scannedFiles++;
      if (file.truncated) truncatedFiles.push(file.path);
      const revision = file.content_revision;
      if (!revision) continue;
      for (const hit of file.matches) {
        matches.push({
          path: file.path, fileId: items[index]?.file_id, line: hit.line, text: hit.snippet,
          location: {
            offset: hit.offset, text: hit.snippet.slice(hit.snippet_offset, hit.snippet_offset + hit.match_length), line: hit.line,
            window: { revision, byteOffset: hit.window_offset, matchOffset: hit.snippet_offset, column: hit.column },
          },
        });
      }
    }
  };
  for (const file of files) {
    if (!workspaceReviewSearchPathSchema.safeParse(file.path).success) {
      failedFiles.push(file.path);
      continue;
    }
    const next = [...batch, file];
    // Leave space for the request ID added by the data channel.
    if (batch.length && utf8.encode(JSON.stringify({ op: "file.search", search: { query, paths: next.map(({ path }) => path) } })).length > 4064) {
      await read(batch);
      batch = [file];
    } else {
      batch = next;
    }
  }
  if (batch.length) await read(batch);
  return { matches, failedFiles, scannedFiles, truncatedFiles };
}
