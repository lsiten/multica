import { EnvironmentRefresh, environmentTerminal } from "@multica/core/runtimes/environment-refresh";
import { useEffect, useMemo, useRef, useState } from "react";
import { Alert, Pressable, RefreshControl, ScrollView, View } from "react-native";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  EnvironmentOperationRequest,
  EnvironmentOperationStatus,
} from "@multica/core/types/environment-operations";
import {
  emptyWorktreeFilters,
  filterWorktreeArchives,
  filterWorktreeInventory,
} from "@multica/core/types/worktree-filters";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { TextField } from "@/components/ui/text-field";
import { EnvironmentPolicyForm } from "@/components/runtime/environment-policy";
import { api } from "@/data/api";
import { useRuntimeAccess } from "@/data/queries/runtime-access";
import { maxEnvironmentSelection,environmentRequest, restoreRequest, type PreviewAction } from "@/lib/environment-plan";
import { useLocale, useT } from "@/lib/i18n";

const size = (bytes: number) => (bytes / 1024 ** 2).toFixed(1) + " MiB";
const running = (op?: EnvironmentOperationStatus) => op?.status === "running" || op?.status === "cancelling";
const tabs = [
  "worktrees.title",
  "worktrees.archive_history",
  "environments.operation_history",
  "environments.policy.title",
] as const;

export default function RuntimeEnvironments() {
  const { ws, id, userId, owned, online, loading, refresh } = useRuntimeAccess();
  const { t } = useT("runtime");
  if (!owned || !online)
    return (
      <View className="flex-1 justify-center gap-3 bg-background p-4">
        <Text>
          {t(loading ? "collaboration:loading" : owned ? "environments.runtime_offline" : "ownerOnly")}
        </Text>
        <Button onPress={() => void refresh()}>
          <Text>{t("collaboration:retry")}</Text>
        </Button>
      </View>
    );
  return <Inventory key={JSON.stringify([ws, id, userId])} ws={ws} id={id} />;
}

function Inventory({ ws, id }: { ws: string; id: string }) {
  const { t } = useT("runtime");
  const locale = useLocale();
  const qc = useQueryClient();
  const prefix = ["environment", ws, id];
  const [tab, setTab] = useState<(typeof tabs)[number]>("worktrees.title");
  const [search, setSearch] = useState("");
  const [selection, setSelected] = useState<Set<string>>(new Set());
  const [jobId, setJobId] = useState("");
  const [unconfirmed, setUnconfirmed] = useState<EnvironmentOperationRequest>();
  const locked = useRef(false);
  const inventory = useQuery({
    queryKey: [...prefix, "inventory"],
    queryFn: ({ signal }) => api.inventory(ws, id, signal),
    retry: false,
  });
  const archives = useQuery({
    queryKey: [...prefix, "archives"],
    queryFn: ({ signal }) => api.archives(ws, id, signal),
    enabled: tab === "worktrees.archive_history",
    retry: false,
  });
  const operations = useQuery({
    queryKey: [...prefix, "operations"],
    queryFn: ({ signal }) => api.environmentOperations(ws, id, signal),
    refetchInterval: (q) => (q.state.data?.some(running) ? 2000 : 10000),
    retry: false,
  });
  const active = operations.data?.find(running);
  const [lastActive, setLastActive] = useState("");
  const activeId = active?.id;
  if (activeId && activeId !== lastActive) setLastActive(activeId);
  const currentId = jobId || activeId || lastActive;
  const job = useQuery({
    queryKey: [...prefix, "operation", currentId],
    queryFn: ({ signal }) => api.environmentOperation(ws, id, { status: currentId }, signal),
    enabled: !!currentId,
    retry: false,
    refetchInterval: (q) => (running(q.state.data) ? 2000 : false),
  });
  const history = operations.data ?? [];
  const fromHistory = history.find((item) => item.id === currentId);
  const receipt = environmentTerminal(fromHistory) && !environmentTerminal(job.data) ? fromHistory : job.data ?? fromHistory;
  const unknown =
    unconfirmed && !history.some((item) => item.id === unconfirmed.id) && receipt?.id !== unconfirmed.id
      ? unconfirmed
      : null;
  const refresh = () => qc.invalidateQueries({ queryKey: prefix });
  const preview = useMutation({
    mutationFn: async (action: PreviewAction) => ({
      action,
      rows: await api.previewEnvironment(ws, id, action),
    }),
    onSuccess: () => setSelected(new Set()),
    onError: () => Alert.alert(t("worktrees.load_failed")),
  });
  const operation = useMutation({
    mutationFn: (command: EnvironmentOperationRequest | { cancel: string }) =>
      api.environmentOperation(ws, id, command),
    onSuccess: (status) => {
      qc.setQueryData([...prefix, "operation", status.id], status);
      setJobId(status.id);
      setUnconfirmed(undefined);
      setTab("environments.operation_history");
    },
    onError: (_error, command) => {
      if ("id" in command) {
        setJobId(command.id);
        setUnconfirmed(command);
        setTab("environments.operation_history");
      } else Alert.alert(t("environments.unconfirmed"));
    },
    onSettled: async () => {
      preview.reset();
      setSelected(new Set());
      await refresh();
      locked.current = false;
    },
  });
  const submit = (command: EnvironmentOperationRequest | { cancel: string }) => {
    if (locked.current) return;
    locked.current = true;
    operation.mutate(command);
  };
  const busy =
    operation.isPending ||
    preview.isPending ||
    running(receipt) ||
    !!active ||
    !!unknown ||
    !operations.isSuccess;
  const filters = { ...emptyWorktreeFilters, workspace: ws, search };
  const rows = filterWorktreeInventory(inventory.data ?? [], filters);
  const historyRows = filterWorktreeArchives(archives.data ?? [], filters);
  const plan = preview.data;
  const visible =
    plan?.rows.filter((entry) => rows.some((row) => row.environmentId === entry.environmentId)) ?? [];
  const allowed=new Set(visible.filter(row=>!row.reason && !!row.revision).map(row=>row.environmentId));
  const selected=new Set([...selection].filter(id=>allowed.has(id)));
  const observer = useMemo(() => new EnvironmentRefresh(ws, id), [ws, id]);
  const resetPreview = preview.reset;
  useEffect(() => {
    const pending = observer.observe(qc, ["environment", ws, id], [job.data, ...(operations.data ?? [])]);
    if (!pending) return;
    void pending.then(() => {
      resetPreview();
      setSelected(new Set());
    });
  }, [ws, id, job.data, operations.data, operations.dataUpdatedAt, qc, resetPreview, observer]);
  const confirm = () => {
    if (!plan || busy || inventory.isFetching) return;
    try {
      const request = environmentRequest(ws, id, plan.action, rows, visible, selected);
      Alert.alert(
        t(
          plan.action === "cleanup"
            ? "worktrees.cleanup_preview"
            : plan.action === "archive"
              ? "worktrees.archive_preview"
              : "worktrees.cache_preview",
        ),
        t(
          plan.action === "cleanup"
            ? "worktrees.cleanup_direct_warning"
            : plan.action === "archive"
              ? "worktrees.archive_preserves"
              : "worktrees.cache_preserves",
        ),
        [
          { text: t("collaboration:cancel"), style: "cancel" },
          {
            text: t("collaboration:confirm"),
            style: plan.action === "cleanup" ? "destructive" : "default",
            onPress: () => submit(request),
          },
        ],
      );
    } catch {
      Alert.alert(t("worktrees.archive_changed"));
    }
  };
  return (
    <ScrollView
      className="flex-1 bg-background"
      contentContainerClassName="gap-3 p-4 pb-12"
      keyboardShouldPersistTaps="handled"
      refreshControl={
        <RefreshControl
          refreshing={inventory.isRefetching}
          onRefresh={() => {
            preview.reset();
            void refresh();
          }}
        />
      }
    >
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerClassName="gap-2">
        {tabs.map((key) => (
          <Button
            key={key}
            variant={tab === key ? "default" : "outline"}
            disabled={preview.isPending || operation.isPending}
            onPress={() => {
              setTab(key);
              setSearch("");
              preview.reset();
              setSelected(new Set());
            }}
          >
            <Text>{t(key)}</Text>
          </Button>
        ))}
      </ScrollView>
      {(operations.isError || inventory.isError || archives.isError) && (
        <Button variant="outline" onPress={() => void refresh()}>
          <Text>{t("collaboration:retry")}</Text>
        </Button>
      )}
      {unknown && (
        <View className="gap-2 rounded-lg border border-border p-3">
          <Text accessibilityRole="alert" className="text-sm text-warning">
            {t("environments.unconfirmed")}
          </Text>
          <Text selectable className="font-mono text-xs">
            {unknown.id}
          </Text>
          <Button
            disabled={job.isFetching}
            onPress={() => {
              setJobId(unknown.id);
              void refresh();
            }}
          >
            <Text>{t("worktrees.refresh")}</Text>
          </Button>
          {job.isError && currentId === unknown.id && (
            <Button
              disabled={operation.isPending || job.isFetching || !!active}
              onPress={() => submit(unknown)}
            >
              <Text>{t("environments.retry_same")}</Text>
            </Button>
          )}
        </View>
      )}
      {receipt && (
        <View className="gap-2 rounded-lg border border-border p-3">
          <Text className="font-semibold">
            {t(`environments.status.${receipt.status}`)} ·{" "}
            {t("environments.operation_progress", { done: receipt.completed, total: receipt.total })}
          </Text>
          {!!receipt.error && (
            <Text selectable className="text-sm text-destructive">
              {receipt.error}
            </Text>
          )}
          {receipt.results.map((row, index) => (
            <Text key={index} numberOfLines={3} className="text-xs text-muted-foreground">
              {inventory.data?.find((item) => item.environmentId === row.environmentId)?.taskName ||
                row.environmentId ||
                row.archiveId}{" "}
              ·{" "}
              {row.reason ||
                (row.restored ? t("worktrees.archive_restored") : size(row.removedBytes || row.archiveBytes))}
            </Text>
          ))}
          {running(receipt) && (
            <Button
              variant="outline"
              disabled={operation.isPending || receipt.status === "cancelling"}
              onPress={() => submit({ cancel: receipt.id })}
            >
              <Text>{t("environments.cancel_operation")}</Text>
            </Button>
          )}
        </View>
      )}
      {tab === "environments.policy.title" ? (
        <EnvironmentPolicyForm ws={ws} id={id} disabled={busy} />
      ) : tab === "environments.operation_history" ? (
        <>
          {!history.length && (
            <Text>{t(operations.isLoading ? "collaboration:loading" : "collaboration:empty")}</Text>
          )}
          {history.map((item) => (
            <Pressable
              key={item.id}
              accessibilityRole="button"
              disabled={!!unknown}
              onPress={() => setJobId(item.id)}
              className="min-h-12 gap-1 border-t border-border py-3 active:bg-secondary"
            >
              <Text>
                {t(item.automatic ? "environments.automatic" : "environments.manual")} · {item.action} ·{" "}
                {t(`environments.status.${item.status}`)}
              </Text>
              <Text className="text-xs text-muted-foreground">
                {new Date(item.startedAt).toLocaleString(locale)} · {item.completed}/{item.total}
              </Text>
            </Pressable>
          ))}
        </>
      ) : (
        <>
          <TextField
            editable={!plan}
            placeholder={t("collaboration:search")}
            value={search}
            onChangeText={setSearch}
          />
          {!plan && (
            <View className="flex-row flex-wrap gap-2">
              {(tab === "worktrees.title"
                ? (["clean_cache", "cleanup"] as const)
                : (["archive"] as const)
              ).map((action) => (
                <Button
                  key={action}
                  variant="outline"
                  disabled={busy || !inventory.isSuccess || !rows.length}
                  onPress={() => preview.mutate(action)}
                >
                  <Text>
                    {t(
                      action === "archive"
                        ? "worktrees.scan_archive"
                        : action === "cleanup"
                          ? "worktrees.scan_cleanup"
                          : "worktrees.scan_cache",
                    )}
                  </Text>
                </Button>
              ))}
            </View>
          )}
          {plan ? (
            <>
              <Text className="text-sm text-muted-foreground">
                {t(
                  plan.action === "cleanup"
                    ? "worktrees.cleanup_direct_warning"
                    : plan.action === "archive"
                      ? "worktrees.archive_preserves"
                      : "worktrees.cache_preserves",
                )}
              </Text>
              {!visible.length && <Text>{t("worktrees.cleanup_none_eligible")}</Text>}
              {visible.length > maxEnvironmentSelection && (
                <Text className="text-sm text-muted-foreground">{t("environments.selection_limit",{count:maxEnvironmentSelection})}</Text>
              )}
              {visible.map((item) => {
                const disabled =
                  (!selected.has(item.environmentId) && selected.size>=maxEnvironmentSelection) || !!item.reason || !item.revision || ("candidates" in item && !item.candidates.length);
                const checked = selected.has(item.environmentId);
                return (
                  <Pressable
                    key={item.environmentId}
                    accessibilityRole="checkbox"
                    disabled={disabled || operation.isPending}
                    accessibilityState={{ checked, disabled }}
                    onPress={() => {
                      const next = new Set(selected);
                      if (checked) next.delete(item.environmentId);
                      else if (next.size<maxEnvironmentSelection) next.add(item.environmentId);
                      setSelected(next);
                    }}
                    className="min-h-12 gap-2 rounded-lg border border-border px-3 py-2 active:bg-secondary"
                  >
                    <Text className={checked ? "font-semibold text-brand" : ""}>
                      {checked ? "✓ " : ""}
                      {rows.find((row) => row.environmentId === item.environmentId)?.taskName}
                    </Text>
                    <Text className="text-xs text-muted-foreground">
                      {item.reason || size("sizeBytes" in item ? item.sizeBytes : item.originalBytes)}
                    </Text>
                    {"candidates" in item &&
                      item.candidates.map((file) => (
                        <Text key={file.path} className="text-xs text-muted-foreground">
                          {file.path}
                        </Text>
                      ))}
                  </Pressable>
                );
              })}
              <Button
                disabled={busy || !selected.size || !inventory.isSuccess || inventory.isFetching}
                variant={plan.action === "cleanup" ? "destructive" : "default"}
                onPress={confirm}
              >
                <Text>
                  {t(
                    plan.action === "archive"
                      ? "worktrees.archive_reclaim"
                      : plan.action === "cleanup"
                        ? "worktrees.clean"
                        : "worktrees.clean_cache",
                  )}{" "}
                  ({selected.size})
                </Text>
              </Button>
              <Button variant="ghost" disabled={operation.isPending} onPress={() => preview.reset()}>
                <Text>{t("collaboration:cancel")}</Text>
              </Button>
            </>
          ) : tab === "worktrees.title" ? (
            <>
              {!rows.length && (
                <Text>{t(inventory.isPending ? "collaboration:loading" : "worktrees.empty")}</Text>
              )}
              {rows.map((row) => (
                <View key={row.environmentId ?? row.path} className="gap-1 border-b border-border py-3">
                  <Text className="font-semibold">
                    {row.taskName} · {size(row.sizeBytes)}
                  </Text>
                  <Text className="text-sm">
                    {[row.projectName, row.squadName, row.agentName].filter(Boolean).join(" · ")}
                  </Text>
                  <Text className="text-xs text-muted-foreground">
                    {t(row.active ? "worktrees.active" : "worktrees.inactive")} ·{" "}
                    {row.protectionReason || row.runStatus}
                  </Text>
                  <Text className="text-xs text-muted-foreground" selectable>
                    {row.path}
                  </Text>
                </View>
              ))}
            </>
          ) : (
            <>
              {!historyRows.length && (
                <Text>{t(archives.isLoading ? "worktrees.archive_loading" : "worktrees.archive_empty")}</Text>
              )}
              {historyRows.map((archive) => (
                <View key={archive.archiveId} className="gap-1 border-b border-border py-3">
                  <Text className="font-semibold">
                    {archive.taskName || archive.taskId} · {size(archive.archiveBytes)}
                  </Text>
                  <Text className="text-xs text-muted-foreground" selectable>
                    {archive.originalPath}
                  </Text>
                  {archive.restoreReason || archive.runtimeId !== id ? (
                    <Text className="text-sm text-warning">
                      {archive.restoreReason || t("worktrees.archive_changed")}
                    </Text>
                  ) : (
                    <Button
                      disabled={busy || !archives.isSuccess}
                      variant="outline"
                      onPress={() =>
                        Alert.alert(
                          t("worktrees.restore_archive"),
                          t("worktrees.restore_preserves") + "\n" + archive.originalPath,
                          [
                            { text: t("collaboration:cancel"), style: "cancel" },
                            {
                              text: t("collaboration:confirm"),
                              onPress: () => submit(restoreRequest(ws, id, archive)),
                            },
                          ],
                        )
                      }
                    >
                      <Text>{t("worktrees.restore_archive")}</Text>
                    </Button>
                  )}
                </View>
              ))}
            </>
          )}
        </>
      )}
    </ScrollView>
  );
}
