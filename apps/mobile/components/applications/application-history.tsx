import { useState } from "react";
import { Alert, View } from "react-native";
import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { instancesOnOlderRevision } from "@multica/core/applications/filters";
import type { Application, ApplicationInstance } from "@multica/core/applications/schema";
import { applicationRevisionDiff } from "@multica/core/applications/revision-diff";
import { api } from "@/data/api";
import { applicationKeys } from "@/data/queries/applications";
import { Text } from "@/components/ui/text";
import { Button } from "@/components/ui/button";
import { useLocale, useT } from "@/lib/i18n";

export function ApplicationHistory({
  app,
  instances,
}: {
  app: Application;
  instances: readonly ApplicationInstance[];
}) {
  const { t } = useT("applications");
  const locale = useLocale();
  const qc = useQueryClient();
  const [target, setTarget] = useState<number>();
  const history = useInfiniteQuery({
    queryKey: applicationKeys.history(app.workspace_id, app.id),
    queryFn: ({ pageParam, signal }) => api.applicationHistory(app.workspace_id, app.id, pageParam, signal),
    initialPageParam: undefined as number | undefined,
    getNextPageParam: (page) => page.next_before_revision ?? undefined,
  });
  const restore = useMutation({
    mutationFn: (revision: number) =>
      api.saveApplication(app.workspace_id, {
        kind: "restore",
        id: app.id,
        input: { revision: app.revision, target_revision: revision },
      }),
    onSettled: () => qc.invalidateQueries({ queryKey: applicationKeys.all(app.workspace_id) }),
    onError: () => Alert.alert(t("collaboration:saveFailed")),
    onSuccess: (restored) => {
      setTarget(undefined);
      const affected = instancesOnOlderRevision(restored, instances);
      Alert.alert(
        t("revision_restored", { revision: restored.revision }),
        affected.length ? t("revision_restart_help", { count: affected.length }) : undefined,
      );
    },
  });
  const rows = history.data?.pages.flatMap((page) => page.revisions) ?? [];
  const selected = rows.find((revision) => revision.revision === target);
  const changes = selected && applicationRevisionDiff(selected, app);
  return (
    <View className="gap-3">
      <Text className="text-sm text-muted-foreground">{t("revision_history_help")}</Text>
      {history.isError && (
        <Button onPress={() => void history.refetch()}>
          <Text>{t("retry")}</Text>
        </Button>
      )}
      {!rows.length && <Text>{t(history.isLoading ? "collaboration:loading" : "no_revisions")}</Text>}
      {rows.map((entry) => (
        <Button
          key={entry.revision}
          variant={target === entry.revision ? "default" : "outline"}
          onPress={() => setTarget(entry.revision)}
          disabled={restore.isPending}
        >
          <Text numberOfLines={1}>
            {t("revision")} {entry.revision} · {new Date(entry.created_at).toLocaleString(locale)}
          </Text>
        </Button>
      ))}
      {history.hasNextPage && (
        <Button variant="ghost" disabled={history.isFetching} onPress={() => void history.fetchNextPage()}>
          <Text>{t("load_more")}</Text>
        </Button>
      )}
      {selected && changes && (
        <>
          <Text className="font-semibold">
            {t("revision_compare", { revision: selected.revision, current: app.revision })}
          </Text>
          {!changes.length && <Text className="text-sm">{t("revision_no_changes")}</Text>}
          {changes.map((change) => (
            <View key={change.path} className="rounded-md bg-secondary p-3">
              <Text className="font-medium">{change.path}</Text>
              <Text selectable className="text-sm">
                {change.before ?? "—"} → {change.after ?? "—"}
              </Text>
            </View>
          ))}
          {selected.revision !== app.revision && (
            <Button
              disabled={restore.isPending}
              onPress={() =>
                Alert.alert(t("restore_revision"), t("restore_revision_help"), [
                  { text: t("cancel"), style: "cancel" },
                  { text: t("restore_revision"), onPress: () => restore.mutate(selected.revision) },
                ])
              }
            >
              <Text>{t("restore_revision")}</Text>
            </Button>
          )}
        </>
      )}
    </View>
  );
}
