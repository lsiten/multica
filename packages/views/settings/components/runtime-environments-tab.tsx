"use client";

import { EnvironmentRefresh, environmentTerminal } from "@multica/core/runtimes/environment-refresh";
import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@multica/core/api";
import { useAuthStore } from "@multica/core/auth";
import { useCurrentWorkspace } from "@multica/core/paths";
import type { WorktreeArchiveResult, WorktreeArchiveSummary } from "@multica/core/types/worktree-archives";
import { environmentOperationBatches, environmentOperationID, type EnvironmentOperationRequest, type EnvironmentOperationStatus } from "@multica/core/types/environment-operations";
import type { WorktreeCacheResult } from "@multica/core/types/managed-worktree";
import type { WorktreeCleanupPreview } from "@multica/core/types/worktree-cleanup";
import { Button } from "@multica/ui/components/ui/button";
import { emptyWorktreeFilters, filterWorktreeArchives, filterWorktreeInventory } from "@multica/core/types/worktree-filters";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@multica/ui/components/ui/select";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@multica/ui/components/ui/dialog";
import { RefreshCw } from "@multica/ui/icons";
import { useLocale, useT } from "../../i18n";
import { SettingsTab } from "./settings-layout";
import { RuntimeEnvironmentResources } from "./runtime-environment-resources";
import { RuntimeEnvironmentPolicy } from "./runtime-environment-policy";
import { WorktreeInventoryFilters } from "./worktree-inventory-filters";
import { useLocalDaemonStatus } from "../../platform/use-local-daemon-status";
import { RuntimeTesting } from "./runtime-testing";
import { RuntimeEnvironmentPicker } from "./runtime-environment-picker";

type EnvironmentPreview = { kind: "cache"; rows: WorktreeCacheResult[] } | { kind: "cleanup"; rows: WorktreeCleanupPreview[] } | { kind: "archive"; rows: WorktreeArchiveResult[] };

export function RuntimeEnvironmentsTab() {
  const workspace = useCurrentWorkspace();
  const { daemonId } = useLocalDaemonStatus();
  const userId = useAuthStore((state) => state.user?.id);
  const { t } = useT("settings");
  return <SettingsTab title={t(($) => $.environments.title)} scope="workspace">
    {workspace && userId && <RuntimeEnvironments key={`${userId}:${workspace.id}`} workspaceId={workspace.id} workspaceSlug={workspace.slug} userId={userId} localDaemonId={daemonId} />}
  </SettingsTab>;
}

export function RuntimeEnvironments({ workspaceId, workspaceSlug, userId, localDaemonId }: { workspaceId: string; workspaceSlug: string; userId: string; localDaemonId?: string | null }) {
  const { t } = useT("settings");
  const locale = useLocale();
  const client = useQueryClient();
  const [choice, setRuntimeId] = useState<string | null>(null);
  const [filters, setFilters] = useState(emptyWorktreeFilters);
  const [preview, setPreview] = useState<EnvironmentPreview | null>(null);
  const [jobId, setJobId] = useState("");
  const [historyOpen, setHistoryOpen] = useState(false);
  const [restore, setRestore] = useState<WorktreeArchiveSummary | null>(null);
  const [unknown, setUnknown] = useState<EnvironmentOperationRequest | null>(null);
  const pendingBatches = useRef<EnvironmentOperationRequest[]>([]);
  const batchHead = useRef("");
  const [lastActive, setLastActive] = useState("");
  const [refreshVersion, setRefreshVersion] = useState(0);
  const prefix = ["workspaces", workspaceId, "runtime-environments", userId];
  const runtimes = useQuery({ queryKey: [...prefix, "runtimes"], queryFn: () => api.listEnvironmentRuntimes(workspaceId, workspaceSlug), retry: false, refetchInterval: 15000 });
  const owned = (runtimes.data ?? []).filter((runtime) => runtime.workspace_id === workspaceId && runtime.owner_id === userId && runtime.runtime_mode === "local");
  const local = localDaemonId ? owned.find((runtime) => runtime.daemon_id === localDaemonId && runtime.status === "online") : undefined;
  // Keep a chosen host pinned when another machine reconnects mid-operation.
  if (choice === null && local) setRuntimeId(local.id);
  const runtimeId = choice ?? "";
  const observer = useMemo(() => new EnvironmentRefresh(workspaceId, runtimeId), [workspaceId, runtimeId]);
  const selected = owned.find((runtime) => runtime.id === runtimeId);
  const ready = !runtimes.isError && selected?.status === "online";
  const inventory = useQuery({ queryKey: [...prefix, runtimeId, "inventory"], queryFn: ({ signal }) => api.executeRuntimeEnvironment(workspaceId, runtimeId, { action: "inventory" }, signal), enabled: ready, retry: false });
  const archives = useQuery({
    queryKey: [...prefix, runtimeId, "archives"],
    queryFn: ({ signal }) => api.executeRuntimeEnvironment(workspaceId, runtimeId, { action: "archives" }, signal),
    enabled: ready && historyOpen, retry: false,
  });
  const operations = useQuery({
    queryKey: [...prefix, runtimeId, "operations"], queryFn: ({ signal }) => api.executeRuntimeEnvironment(workspaceId, runtimeId, { action: "operations" }, signal),
    enabled: ready, retry: false,
    refetchInterval: (query) => query.state.data?.some((item) => ["running", "cancelling"].includes(item.status)) ? 2000 : 10000,
  });
  const activeId = operations.data?.find((item) => ["running", "cancelling"].includes(item.status))?.id;
  if (activeId && activeId !== lastActive) setLastActive(activeId);
  const selectedJobId = jobId || activeId || lastActive;
  const job = useQuery({
    queryKey: [...prefix, runtimeId, "operation", selectedJobId], queryFn: ({ signal }) => api.executeRuntimeEnvironment(workspaceId, runtimeId, { action: "operation_status", operation_id: selectedJobId }, signal),
    enabled: ready && !!selectedJobId, retry: false,
    refetchInterval: (query) => query.state.data && ["running", "cancelling"].includes(query.state.data.status) ? 2000 : false,
  });
  const scan = useMutation({
    mutationFn: async (kind: "cache" | "cleanup" | "archive") => kind === "archive"
      ? { kind, rows: await api.executeRuntimeEnvironment(workspaceId, runtimeId, { action: "archive_preview" }) }
      : kind === "cache"
      ? { kind, rows: await api.executeRuntimeEnvironment(workspaceId, runtimeId, { action: "cache_preview" }) }
      : { kind, rows: await api.executeRuntimeEnvironment(workspaceId, runtimeId, { action: "cleanup_preview" }) },
    onSuccess: (result) => setPreview(result),
  });
  const rememberJob = (status: EnvironmentOperationStatus) => {
    setJobId(status.id);
    client.setQueryData([...prefix, runtimeId, "operation", status.id], status);
  };
  const start = useMutation({
    mutationFn: (request: EnvironmentOperationRequest) => api.executeRuntimeEnvironment(workspaceId, runtimeId, { action: "operation_start", operation: request }),
    onSuccess: (status) => { rememberJob(status); setUnknown(null); setRestore(null); setPreview(null); void operations.refetch(); },
    onError: (_error, request) => {
      pendingBatches.current = [];
      setUnknown(request);
      setJobId(request.id);
      setRestore(null);
      setPreview(null);
      void operations.refetch();
      void client.invalidateQueries({ queryKey: [...prefix, runtimeId, "operation", request.id] });
    },
  });
  const cancel = useMutation({ mutationFn: () => api.executeRuntimeEnvironment(workspaceId, runtimeId, { action: "operation_cancel", operation_id: selectedJobId }), onSuccess: (status) => { rememberJob(status); void operations.refetch(); } });
  const startOperation = start.mutate;
  const unresolved = unknown && !operations.data?.some((op) => op.id === unknown.id) && job.data?.id !== unknown.id ? unknown : null;
  const invalidateResources = () => {
    void client.invalidateQueries({ queryKey: [...prefix, runtimeId, "inventory"] });
    void client.invalidateQueries({ queryKey: [...prefix, runtimeId, "archives"] });
  };
  const fromHistory = operations.data?.find((row) => row.id === selectedJobId);
  const receipt = environmentTerminal(fromHistory) && !environmentTerminal(job.data) ? fromHistory : job.data ?? fromHistory;
  useEffect(() => {
    if (!ready || start.isPending) return;
    const pending = observer.observe(client,
      ["workspaces", workspaceId, "runtime-environments", userId, runtimeId],
      [job.data, ...(operations.data ?? [])],
    );
    if (!pending) return;
    setPreview(null);
    setRestore(null);
    void pending.then((ok) => { if (ok) setRefreshVersion((n) => n + 1); });
  }, [client, workspaceId, userId, runtimeId, ready, observer, job.data, operations.data, operations.dataUpdatedAt, start.isPending]);
  useEffect(() => {
    if (!receipt || !observer.has(receipt.id) || batchHead.current !== receipt.id || start.isPending) return;
    batchHead.current = "";
    if (receipt.status !== "completed") { pendingBatches.current = []; return; }
    const next = pendingBatches.current.shift();
    if (next) {
      batchHead.current = next.id;
      startOperation(next);
    }
  }, [receipt, observer, refreshVersion, start.isPending, startOperation]);
  const running = !!receipt && ["running", "cancelling"].includes(receipt.status);
  const otherRunning = operations.data?.some((item) => ["running", "cancelling"].includes(item.status)) ?? false;
  const busy = !!unresolved || scan.isPending || start.isPending || cancel.isPending || running || otherRunning;
  const error = runtimes.error ?? inventory.error ?? archives.error ?? operations.error ?? scan.error ?? start.error ?? cancel.error ?? job.error;
  const visibleRows = filterWorktreeInventory(inventory.data ?? [], { ...filters, workspace: workspaceId });
  const history = filterWorktreeArchives(archives.data ?? [], { ...filters, workspace: workspaceId });
  const eligible = preview ? preview.rows.filter((row) => row.workspaceId === workspaceId && !row.reason && /^[a-f0-9]{64}$/.test(row.environmentId) && /^[a-f0-9]{64}$/.test(row.revision) && visibleRows.some((item) => item.environmentId === row.environmentId) && (preview.kind !== "cache" || ("candidates" in row && row.candidates.length > 0))) : [];
  const executePreview = () => {
    if (!preview) return;
    const batches = environmentOperationBatches(preview.kind === "cache" ? "clean_cache" : preview.kind, eligible.map((row) => ({ environment_id: row.environmentId, revision: row.revision })));
    const first = batches.shift();
    if (!first) return;
    pendingBatches.current = batches;
    batchHead.current = first.id;
    start.mutate(first);
  };

  const reasonLabel = (reason: string) => {
    switch (reason) {
      case "active": return t(($) => $.desktop.worktrees.active);
      case "review": return t(($) => $.desktop.worktrees.review_active);
      case "scope_changed": case "unowned": return t(($) => $.desktop.worktrees.unowned);
      case "preview_changed": return t(($) => $.desktop.worktrees.archive_changed);
      case "existing_environment": return t(($) => $.desktop.worktrees.restore_existing);
      case "reclaim_failed": return t(($) => $.desktop.worktrees.archive_reclaim_failed);
      default: return t(($) => $.desktop.worktrees.unavailable);
    }
  };
  return <div className="space-y-5">
    <RuntimeEnvironmentPicker runtimes={owned} runtimeId={runtimeId} disabled={busy && !unresolved} onChange={(value) => {
      setRuntimeId(value); setFilters(emptyWorktreeFilters); setJobId(""); setPreview(null); setRestore(null); setUnknown(null);
      pendingBatches.current = []; batchHead.current = ""; setLastActive("");
      scan.reset(); start.reset(); cancel.reset();
    }} />
    <RuntimeTesting key={runtimeId} workspaceId={workspaceId} workspaceSlug={workspaceSlug}
      selected={runtimes.isError ? undefined : selected} local={local} />
    <div className="flex flex-wrap items-center gap-3">
      <Button variant="outline" size="sm" disabled={!ready || busy || inventory.isFetching} onClick={invalidateResources}><RefreshCw className="size-3.5" />{t(($) => $.desktop.worktrees.refresh)}</Button>
    </div>
    {runtimes.isSuccess && owned.length === 0 && <p className="text-body text-muted-foreground">{t(($) => $.environments.no_owned_runtimes)}</p>}
    {error && <p role="alert" className="break-words text-body text-destructive">{error.message}</p>}
    {ready && <>
      {unresolved && <div role="alert" className="space-y-2 rounded-lg border p-3 text-caption">
        <p>{t(($) => $.environments.unconfirmed)}</p>
        <p className="break-all font-mono">{unresolved.id}</p>
        <Button size="sm" variant="outline" disabled={job.isFetching} onClick={() => { void job.refetch(); void operations.refetch(); }}>
          {t(($) => $.desktop.worktrees.refresh)}
        </Button>
        {job.isError && <Button size="sm" variant="outline" disabled={job.isFetching || start.isPending}
          onClick={() => start.mutate(unresolved)}>{t(($) => $.environments.retry_same)}</Button>}
      </div>}
      <RuntimeEnvironmentPolicy key={runtimeId} workspaceId={workspaceId} runtimeId={runtimeId} userId={userId} disabled={busy} />
      {!!operations.data?.length && <Select disabled={start.isPending || pendingBatches.current.length > 0} items={[{ value: "", label: t(($) => $.environments.operation_history) }, ...operations.data.map((item) => ({ value: item.id, label: `${item.automatic ? t(($) => $.environments.automatic) : t(($) => $.environments.manual)} · ${new Date(item.startedAt).toLocaleString(locale)} · ${item.completed}/${item.total}` }))]} value={selectedJobId} onValueChange={(value) => setJobId(value ?? "")}>
        <SelectTrigger aria-label={t(($) => $.environments.operation_history)}><SelectValue /></SelectTrigger>
        <SelectContent><SelectItem value="">{t(($) => $.environments.operation_history)}</SelectItem>{operations.data.map((item) => <SelectItem key={item.id} value={item.id}>{item.automatic ? t(($) => $.environments.automatic) : t(($) => $.environments.manual)} · {new Date(item.startedAt).toLocaleString(locale)} · {item.completed}/{item.total}</SelectItem>)}</SelectContent>
      </Select>}
      <WorktreeInventoryFilters rows={inventory.data ?? []} filters={filters} onChange={setFilters} disabled={busy} hideWorkspace />
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" size="sm" disabled={busy || !inventory.isSuccess} onClick={() => { start.reset(); scan.mutate("cache"); }}>{t(($) => $.desktop.worktrees.scan_cache)}</Button>
        <Button variant="outline" size="sm" disabled={busy || !inventory.isSuccess} onClick={() => { start.reset(); scan.mutate("cleanup"); }}>{t(($) => $.desktop.worktrees.scan_cleanup)}</Button>
      </div>
      <details className="space-y-3 text-caption" open={historyOpen} onToggle={(event) => setHistoryOpen(event.currentTarget.open)}>
        <summary className="cursor-pointer font-medium">{t(($) => $.desktop.worktrees.archive_history)}</summary>
        {historyOpen && (
        <Button variant="outline" size="sm" disabled={busy || !inventory.isSuccess} onClick={() => { start.reset(); scan.mutate("archive"); }}>
          {t(($) => $.desktop.worktrees.scan_archive)}
        </Button>
        )}
        {archives.isError && <p role="alert" className="text-destructive">{archives.error.message}</p>}
        {archives.isPending && <p>{t(($) => $.desktop.worktrees.archive_loading)}</p>}
        {archives.isSuccess && !history.length && <p>{t(($) => $.desktop.worktrees.archive_empty)}</p>}
        {history.map((row) => <div key={row.archiveId} className="flex flex-wrap items-center gap-2">
          <div className="min-w-0 flex-1 break-words">
            <p>{row.taskName || row.taskId} · {new Date(row.createdAt).toLocaleString(locale)}</p>
            <p className="text-muted-foreground">{row.originalPath}</p>
            {!!row.restoreReason && <p>{reasonLabel(row.restoreReason)}</p>}
          </div>
          <Button size="sm" variant="outline" disabled={busy || !!row.restoreReason || archives.isError} onClick={() => setRestore(row)}>
            {t(($) => $.desktop.worktrees.restore_archive)}
          </Button>
        </div>)}
      </details>
      {receipt && <div role="status" className="space-y-2 rounded-lg border p-3 text-caption">
        <p>{t(($) => $.environments.operation_progress, { done: receipt.completed, total: receipt.total })} · {t(($) => $.environments.status[receipt.status])}</p>
        <p className="break-all font-mono">{receipt.id}</p>
        {pendingBatches.current.length > 0 && <p>{t(($) => $.environments.batch_pending, { count: pendingBatches.current.reduce((count, batch) => count + batch.selections.length, 0) })}</p>}
        {receipt.error && <p className="text-destructive">{receipt.error}</p>}
        {receipt.results.map((result, index) => <p key={`${result.environmentId}:${index}`} className="break-words">{inventory.data?.find((row) => row.environmentId === result.environmentId)?.taskName || result.environmentId || result.archiveId} · {result.reason ? reasonLabel(result.reason) : result.restored ? t(($) => $.desktop.worktrees.archive_restored) : result.reclaimed && result.archiveId ? t(($) => $.desktop.worktrees.archive_reclaimed, { size: (result.archiveBytes / 1024 ** 2).toFixed(1) + " MiB" }) : result.reclaimed ? t(($) => $.desktop.worktrees.cleanup_deleted, { size: `${(result.removedBytes / 1024 ** 2).toFixed(1)} MiB` }) : t(($) => $.desktop.worktrees.cache_removed, { count: result.removedCount, size: `${(result.removedBytes / 1024 ** 2).toFixed(1)} MiB` })}</p>)}
        {running && <Button variant="outline" size="sm" disabled={cancel.isPending || receipt.status === "cancelling"} onClick={() => cancel.mutate()}>{t(($) => $.environments.cancel_operation)}</Button>}
        {!running && <Button variant="outline" size="sm" onClick={() => { void inventory.refetch();  }}>{t(($) => $.desktop.worktrees.refresh)}</Button>}
      </div>}
      <RuntimeEnvironmentResources workspaceSlug={workspaceSlug} rows={visibleRows} />
    </>}
    <Dialog open={!!restore} onOpenChange={(open) => { if (!open && !start.isPending) setRestore(null); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t(($) => $.desktop.worktrees.restore_archive)}</DialogTitle>
          <DialogDescription>{t(($) => $.desktop.worktrees.restore_preserves)}</DialogDescription>
        </DialogHeader>
        <p className="break-words font-mono text-caption">{restore?.originalPath}</p>
        <DialogFooter>
          <Button variant="ghost" disabled={start.isPending} onClick={() => setRestore(null)}>{t(($) => $.desktop.daemon.cancel)}</Button>
          <Button disabled={!ready || busy || !restore} onClick={() => {
            if (restore && restore.workspaceId === workspaceId && restore.runtimeId === runtimeId) start.mutate({
              id: environmentOperationID(), action: "restore", selections: [], archive_id: restore.archiveId,
            });
          }}>{t(($) => $.desktop.worktrees.restore_archive)}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    <Dialog open={preview !== null} onOpenChange={(open) => { if (!open && !start.isPending) setPreview(null); }}>
      <DialogContent>
        <DialogHeader><DialogTitle>{preview?.kind === "cache" ? t(($) => $.desktop.worktrees.cache_preview) : preview?.kind === "archive" ? t(($) => $.desktop.worktrees.archive_preview) : t(($) => $.desktop.worktrees.cleanup_preview)}</DialogTitle><DialogDescription>{preview?.kind === "cache" ? t(($) => $.desktop.worktrees.cache_preserves) : preview?.kind === "archive" ? t(($) => $.desktop.worktrees.archive_preserves) : t(($) => $.desktop.worktrees.cleanup_direct_warning)}</DialogDescription></DialogHeader>
        {preview && <div className="max-h-64 space-y-2 overflow-y-auto text-caption">
          {preview?.rows.filter((row) => visibleRows.some((item) => item.environmentId === row.environmentId)).map((row) => <p className="break-words" key={row.environmentId}>{visibleRows.find((item) => item.environmentId === row.environmentId)?.taskName} · {row.reason ? reasonLabel(row.reason) : `${((("sizeBytes" in row ? row.sizeBytes : row.originalBytes)) / 1024 ** 2).toFixed(1)} MiB`}</p>)}
          {eligible.length === 0 && <p>{t(($) => $.desktop.worktrees.cleanup_none_eligible)}</p>}
        </div>}
        <DialogFooter><Button variant="ghost" disabled={start.isPending} onClick={() => setPreview(null)}>{t(($) => $.desktop.daemon.cancel)}</Button><Button variant={preview?.kind === "cleanup" ? "destructive" : "default"} disabled={!ready || busy || start.isError || eligible.length === 0} onClick={executePreview}>{preview?.kind === "cache" ? t(($) => $.desktop.worktrees.clean_cache) : preview?.kind === "archive" ? t(($) => $.desktop.worktrees.archive_reclaim) : t(($) => $.desktop.worktrees.clean)}</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  </div>;
}
