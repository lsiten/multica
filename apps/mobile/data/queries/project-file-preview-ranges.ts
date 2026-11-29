import { infiniteQueryOptions } from "@tanstack/react-query";
import { previewByteLimit, type ProjectDirectorySource, type WorkspacePreviewDownloadPin } from "@/data/project-directory";
import { readPeerPreviewRange } from "@/data/workspace-review-metadata";
import { cachedDirectoryRuntime, projectDirectoryKey } from "./project-directory";

class WorkspacePreviewRangeUnavailable extends Error {
  readonly name = "WorkspacePreviewRangeUnavailable";

  constructor() {
    super("The next workspace preview range is unavailable");
  }
}

export function nextWorkspacePreviewOffset(page: { readonly has_more: boolean; readonly next_offset: number }) {
  return page.has_more && page.next_offset > 0 && page.next_offset <= previewByteLimit - 4
    ? page.next_offset
    : undefined;
}

export function projectFilePreviewRangesOptions(source: ProjectDirectorySource, start: {
  readonly pin?: WorkspacePreviewDownloadPin;
  readonly offset?: number;
}) {
  const { pin, offset } = start;
  return infiniteQueryOptions({
    queryKey: [...projectDirectoryKey(source), source.chatSessionId, "preview", pin?.path, "ranges", pin, offset] as const,
    enabled: false,
    gcTime: 0,
    retry: false,
    initialPageParam: offset,
    queryFn: async ({ client, pageParam, signal }) => {
      if (!pin || pageParam === undefined) throw new WorkspacePreviewRangeUnavailable();
      const runtime = cachedDirectoryRuntime(client, source);
      const range = await readPeerPreviewRange(source, { pin, offset: pageParam, runtime }, signal);
      if (!range || range.next_offset <= pageParam) throw new WorkspacePreviewRangeUnavailable();
      return range;
    },
    getNextPageParam: nextWorkspacePreviewOffset,
  });
}
