import type { PagedReviewInput } from "@multica/core/types/local-review-pages";
import type { DocumentTextLocation } from "@multica/core/chat";
import { isInternalWorkspacePath } from "@multica/core/types/local-review";
import { TEXT_PREVIEW_BASENAMES, TEXT_PREVIEW_EXTENSIONS } from "../../editor/utils/text-preview-whitelist.generated";
import { requestReviewPage } from "../../platform/local-review-pages";
import { readWorkspaceChildDirectory, type DirectorySearchCursor } from "./workspace-directory-query";
import { connectWorkspaceReviewPeer, type WorkspaceReviewPeerScope } from "../../platform/workspace-review-peers";
import { readPeerWorkspaceContent } from "./workspace-content-search-peer";

export interface SearchFile { readonly path: string; readonly file_id?: string; }
export interface ContentSearchCursor {
  readonly directories?: DirectorySearchCursor;
  readonly files: readonly SearchFile[];
}
export interface ContentSearchMatch {
  readonly path: string;
  readonly fileId?: string;
  readonly directoryId?: string;
  readonly line: number;
  readonly text: string;
  readonly location: DocumentTextLocation;
}

export interface ContentSearchResults {
  readonly matches: readonly ContentSearchMatch[];
  readonly scannedFiles: number;
  readonly failedFiles: readonly string[];
  readonly truncatedFiles: readonly string[];
}

function supportsContentSearch(path: string) {
  const basename = path.split("/").at(-1)?.toLowerCase() ?? "";
  const extension = basename.includes(".") ? basename.split(".").at(-1) ?? "" : "";
  return TEXT_PREVIEW_BASENAMES.has(basename) || TEXT_PREVIEW_EXTENSIONS.has(extension);
}

// Each explicit batch bounds directory work and file reads independently, so a
// tree of empty folders cannot monopolize traversal without yielding results.
export async function readWorkspaceContentSearchBatch(input: {
  readonly request: PagedReviewInput;
  readonly term: string;
  readonly cursor: ContentSearchCursor;
  readonly peer?: WorkspaceReviewPeerScope;
}, signal: AbortSignal) {
  let directories = input.cursor.directories;
  let files = input.cursor.files;
  let directoryReads = 0;
  if (input.peer && directories && files.length < 8) {
    if (!await connectWorkspaceReviewPeer(input.peer, signal)) throw new Error("Workspace search peer is unavailable");
  }
  while (files.length < 8 && directories && directoryReads < 4) {
    signal.throwIfAborted();
    const cursor: DirectorySearchCursor = directories;
    const page = await readWorkspaceChildDirectory(input.request, { ...cursor, peer: input.peer }, signal);
    directoryReads++;
    directories = cursor.next;
    if (page.next) directories = { path: cursor.path, ...page.next, next: directories };
    for (const entry of page.entries) {
      if (isInternalWorkspacePath(entry.path)) continue;
      if (entry.directory) {
        if (page.recursive === false) directories = { path: entry.path, offset: 0, next: directories };
      } else if (supportsContentSearch(entry.path)) files = [...files, entry];
    }
  }
  const batch = files.slice(0, 8);
  files = files.slice(batch.length);
  const result = input.peer
    ? await readPeerWorkspaceContent({ scope: input.peer, term: input.term, files: batch }, signal)
    : await readLegacyWorkspaceContent({ ...input, files: batch }, signal);
  const next: ContentSearchCursor | undefined = directories || files.length ? { directories, files } : undefined;
  return { ...result, next };
}

async function readLegacyWorkspaceContent(input: {
  readonly request: PagedReviewInput;
  readonly term: string;
  readonly files: readonly SearchFile[];
}, signal: AbortSignal): Promise<ContentSearchResults> {
  let scannedFiles = 0;
  const matches: ContentSearchMatch[] = [];
  const failedFiles: string[] = [];
  const truncatedFiles: string[] = [];
  const pattern = new RegExp(input.term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu");
  for (const file of input.files) {
    signal.throwIfAborted();
    try {
      const response = await requestReviewPage({ ...input.request, action: "file_content", relative_path: file.path, file_id: file.file_id, offset: 0, limit: 65536 }, signal);
      signal.throwIfAborted();
      if (!("content" in response) || !("encoding" in response.content) || response.content.encoding !== "utf8") throw new TypeError("Text file content expected");
      scannedFiles++;
      if (response.content.has_more) truncatedFiles.push(file.path);
      let fileMatches = 0;
      let lineOffset = 0;
      for (const [index, line] of response.content.text.split("\n").entries()) {
        const match = pattern.exec(line);
        const startOffset = lineOffset;
        lineOffset += line.length + 1;
        if (!match) continue;
        const start = Math.max(0, match.index - 60);
        matches.push({ path: "path" in response ? response.path : file.path,
          fileId: "file_id" in response && typeof response.file_id === "string" ? response.file_id : undefined,
          directoryId: "directory_id" in response && typeof response.directory_id === "string" ? response.directory_id : undefined,
          line: index + 1, text: line.slice(start, start + 180), location: { offset: startOffset + match.index, text: match[0], line: index + 1 } });
        if (++fileMatches === 3) break;
      }
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof Error)) throw error;
      failedFiles.push(file.path);
    }
  }
  return { matches, scannedFiles, failedFiles, truncatedFiles };
}
