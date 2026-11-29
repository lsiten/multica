import { useState } from "react";
import { skipToken, useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { useAuthStore } from "@multica/core/auth";
import { Button } from "@multica/ui/components/ui/button";
import { useT } from "../../i18n";
import { readGitManifest, readLocalIndex, readGitHistory } from "../../platform/local-review-pages";
import { LocalReviewFileBrowser, LocalReviewPatch } from "./local-review-file-browser";
import { LocalReviewError } from "./local-review-error";
import type { GitChangesRequest, GitCommitAction } from "./git-changes-panel";

export const GIT_METADATA_STALE_MS = 15_000;

async function readCheckoutOverview(request: GitChangesRequest, signal: AbortSignal) {
  try {
    return await readLocalIndex({ ...request, index_side: "overview" }, signal, { waitForGitPeer: true });
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof Error) ||
      !/^(?:Error invoking remote method ['"]daemon:read-local-review-page['"]:\s*(?:Error:\s*)?)?invalid checkout index side$/.test(error.message.trim())) throw error;
    return readLocalIndex({ ...request, index_side: undefined }, signal);
  }
}

export function GitUncommittedChanges({ request, compact = false }: { readonly request: GitChangesRequest; readonly compact?: boolean }) {
  const { t } = useT("issues");
  const accountId = useAuthStore((state) => state.user?.id);
  const [side, setSide] = useState<"unstaged" | "staged">("unstaged");
  const [selectedPath, setSelectedPath] = useState("");
  const index = useQuery({
    queryKey: ["git-uncommitted-overview", accountId, request],
    meta: { workspaceDirectory: request },
    queryFn: ({ signal }) => readCheckoutOverview(request, signal),
    staleTime: ({ state: { data } }) => data && !data.staged_version_id && !data.unstaged_version_id ? GIT_METADATA_STALE_MS : 0,
    retry: false, networkMode: "always", refetchOnWindowFocus: false, refetchOnReconnect: false,
  });
  const data = index.isError ? undefined : index.data;
  const status = data?.status;
  const statusFiles = status?.files.filter((file) => side === "staged" ? file.staged : file.unstaged || file.untracked) ?? [];
  const listedPaths = new Set(statusFiles.map((file) => file.path));
  const files = statusFiles.flatMap((file) => {
    const code = side === "staged" ? file.index_code : file.working_code;
    if (code !== "R" || !file.old_path || listedPaths.has(file.old_path)) return [file];
    // The pinned pager exposes the two sides of a rename as an add and a delete.
    return [file, { ...file, path: file.old_path, old_path: undefined,
      index_code: side === "staged" ? "D" : " ", working_code: side === "unstaged" ? "D" : " " }];
  });
  const selectedIndex = files.findIndex((file) => file.path === selectedPath);
  const activeFile = files[selectedIndex];
  const previousFile = files[selectedIndex - 1];
  const nextFile = files[selectedIndex + 1];
  const legacyVersion = side === "staged" ? data?.staged_version_id : data?.unstaged_version_id;
  const snapshot = useQuery({
    queryKey: ["git-uncommitted-file", accountId, request, status?.index_id, status?.head, status?.branch, side, activeFile?.path],
    queryFn: status && activeFile && !legacyVersion ? ({ signal }) => readLocalIndex({
      ...request, index_side: side, file_path: activeFile.path,
      index_id: status.index_id, head: status.head, branch: status.branch,
    }, signal, { waitForGitPeer: true }) : skipToken,
    retry: false, gcTime: 0, staleTime: Infinity, networkMode: "always", refetchOnWindowFocus: false,
  });
  const capturedVersion = side === "staged" ? snapshot.data?.staged_version_id : snapshot.data?.unstaged_version_id;
  const versionId = legacyVersion ?? capturedVersion;
  const chooseSide = (next: typeof side) => {
    if (next === side) return;
    setSide(next);
    setSelectedPath("");
  };
  return <div className="space-y-3">
    <Button variant="outline" size="sm" disabled={index.isFetching} onClick={() => {
      setSelectedPath("");
      void index.refetch();
    }}>{t(($) => $.local_review.refresh)}</Button>
    {index.isPending && <p role="status">{t(($) => $.local_review.loading)}</p>}
    {index.error && <LocalReviewError error={index.error} id="git-index-error" />}
    {data && <p className="break-all text-caption">{data.status.branch} · {data.status.head.slice(0, 12)}</p>}
    {(index.isError || !!data?.status.files.length) && (
      <div className="flex gap-1">
        <Button size="sm" variant={side === "unstaged" ? "secondary" : "ghost"} aria-pressed={side === "unstaged"} onClick={() => chooseSide("unstaged")}>
          {t(($) => $.local_review.unstaged)}
        </Button>
        <Button size="sm" variant={side === "staged" ? "secondary" : "ghost"} aria-pressed={side === "staged"} onClick={() => chooseSide("staged")}>
          {t(($) => $.local_review.staged)}
        </Button>
      </div>
    )}
    {data && (files.length === 0 ? <p role="status">{t(($) => $.local_review.empty)}</p> : (
      <nav aria-label={t(($) => $.local_review.files)} className="max-h-56 overflow-y-auto">
        <ul>{files.map((file) => <li key={file.path}>
          <Button variant={activeFile?.path === file.path ? "secondary" : "ghost"} size="sm" aria-pressed={activeFile?.path === file.path}
            disabled={index.isFetching} onClick={() => setSelectedPath(file.path)} className="h-auto min-h-7 w-full justify-start whitespace-normal py-1 text-start">
            <span aria-hidden="true" className="shrink-0 font-mono text-muted-foreground">{file.index_code}{file.working_code}</span>
            <span className="min-w-0 break-all">{file.old_path ? `${file.old_path} → ` : ""}{file.path}</span>
          </Button>
        </li>)}</ul>
      </nav>
    ))}
    {activeFile && status && <>
      {snapshot.isFetching && <p role="status">{t(($) => $.local_review.loading)}</p>}
      {snapshot.error && <LocalReviewError error={snapshot.error} id="git-index-diff-error" />}
      {versionId && !snapshot.error && <LocalReviewPatch accountId={accountId} key={`${side}:${versionId}:${activeFile.path}`}
        request={{ ...request, target: status.branch }} manifest={{ version_id: versionId, header: { target: status.branch } }}
        filePath={activeFile.path} layout={compact ? "unified" : "split"} navigation={{
          previous: previousFile && (() => setSelectedPath(previousFile.path)),
          next: nextFile && (() => setSelectedPath(nextFile.path)),
          loading: index.isFetching,
        }} comments={[]} commentSide="new" />}
      {!versionId && !snapshot.isFetching && !snapshot.error && <p className="text-caption text-muted-foreground">{t(($) => $.git_changes.diff_unavailable)}</p>}
    </>}
  </div>;
}

const firstHistoryPage: { readonly offset: number; readonly head?: string } = { offset: 0 };

export function GitCommitList({ request, compact = false, renderCommitAction }: {
  readonly request: GitChangesRequest;
  readonly compact?: boolean;
  readonly renderCommitAction?: GitCommitAction;
}) {
  const { t } = useT("issues");
  const accountId = useAuthStore((state) => state.user?.id);
  const [selectedCommit, setSelectedCommit] = useState("");
  const queryClient = useQueryClient();
  const queryKey = ["git-commits", accountId, request];
  const commits = useInfiniteQuery({
    queryKey,
    queryFn: ({ pageParam, signal }) => readGitHistory({ ...request, ...pageParam, limit: 100 }, signal, { waitForGitPeer: true }),
    initialPageParam: firstHistoryPage,
    getNextPageParam: (last) => last.has_more ? { offset: last.next_offset, head: last.head } : undefined,
    staleTime: Infinity,
    retry: false, networkMode: "always", refetchOnWindowFocus: false,
  });
  const entries = [...new Map(
    commits.data?.pages.flatMap((page) => page.commits.map((entry) => [entry.sha, entry] as const)),
  ).values()];
  const selected = entries.find((entry) => entry.sha === selectedCommit) ?? entries[0];
  const commit = selected?.sha ?? "";
  const diff = useQuery({
    queryKey: ["git-commit-diff", accountId, request, commit],
    queryFn: ({ signal }) => readGitManifest({ ...request, git_scope: "commit", commit_sha: commit, target: "", git_metadata_only: true }, signal, { waitForGitPeer: true }),
    staleTime: ({ state: { data } }) => data?.git_metadata_only ? GIT_METADATA_STALE_MS : 0,
    enabled: !!commit, retry: false, networkMode: "always", refetchOnWindowFocus: false,
  });
  return <div className="space-y-2">
    <div className="flex min-w-0 flex-wrap items-end gap-2">
      {selected && <label className="flex min-w-0 grow basis-48 flex-col gap-1 text-caption">
        {t(($) => $.git_changes.commits)}
        <select className="h-8 w-full truncate rounded-md border bg-background px-2" title={selected.subject} value={commit} onChange={(event) => setSelectedCommit(event.target.value)}>
          {entries.map((entry) => <option key={entry.sha} value={entry.sha}>{entry.subject} · {entry.sha.slice(0, 12)}</option>)}
        </select>
      </label>}
      <Button variant="outline" size="sm" disabled={commits.isFetching} onClick={() => {
        setSelectedCommit("");
        void queryClient.resetQueries({ queryKey, exact: true });
      }}>{t(($) => $.local_review.refresh)}</Button>
      {commits.hasNextPage && !commits.error && (
        <Button variant="outline" size="sm" disabled={commits.isFetching} onClick={() => void commits.fetchNextPage()}>
          {t(($) => $.local_review.load_more_commits)}
        </Button>
      )}
      {!!commit && !commits.isError && renderCommitAction?.(request.path, commit)}
    </div>
    {commits.isPending && <p role="status">{t(($) => $.local_review.loading)}</p>}
    {commits.error && <LocalReviewError error={commits.error} id="git-commits-error" />}
    {commits.data?.pages[0]?.commits.length === 0 && <p role="status">{t(($) => $.local_review.empty)}</p>}
    {diff.isFetching && <p role="status">{t(($) => $.local_review.loading)}</p>}
    {diff.error && <LocalReviewError error={diff.error} id="git-commit-diff-error" />}
    {!diff.error && diff.data && <LocalReviewFileBrowser accountId={accountId} compact={compact} requireExplicitSelection diffLayout={compact ? "unified" : "split"} changesLabel={t(($) => $.git_changes.commits)} key={diff.data.version_id} request={request} manifest={diff.data} />}
  </div>;
}
