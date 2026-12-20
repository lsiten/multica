import { Alert, View } from "react-native";
import { useMutation, useQueryClient, useQuery } from "@tanstack/react-query";
import type { ApplicationBoard, ApplicationOperation } from "@multica/core/applications/schema";
import { runtimeDisplayLabel } from "@multica/core/runtimes/display";
import { runtimeListOptions } from "@/data/queries/runtimes";
import { projectListOptions } from "@/data/queries/projects";
import { applicationKeys, useSubmitApplication } from "@/data/queries/applications";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { useLocale, useT } from "@/lib/i18n";

export function ApplicationActivity({
  ws,
  board,
  stale,
  id,
}: {
  ws: string;
  board: ApplicationBoard;
  stale: ReadonlyMap<string, number>;
  id?: string;
}) {
  const { t } = useT("applications");
  const locale = useLocale();
  const qc = useQueryClient();
  const submit = useSubmitApplication(ws);
  const projects = useQuery(projectListOptions(ws));
  const hosts = useQuery(runtimeListOptions(ws));
  const host = (id: string) => {
    const row = hosts.data?.find((entry) => entry.id === id && entry.workspace_id === ws);
    return row ? runtimeDisplayLabel(row) : String(t("private_runtime"));
  };
  const project = (id: string) => {
    const projectId = board.applications.find((app) => app.id === id)?.project_id;
    return projects.data?.find((item) => item.id === projectId)?.title ?? t("collaboration:unknown");
  };
  const operations = board.operations.filter(
    (op) => !id || op.application_id === id || op.steps.some((step) => step.application_id === id),
  );
  const cancel = useMutation({
    mutationFn: (op: ApplicationOperation) => submit(op.application_id, { cancel: op.id }),
    onSettled: () => qc.invalidateQueries({ queryKey: applicationKeys.board(ws) }),
    onError: () => Alert.alert(t("collaboration:saveFailed")),
  });
  const name = (id: string) => board.applications.find((app) => app.id === id)?.name ?? id;
  if (!operations.length) return <Text className="text-muted-foreground">{t("no_activity")}</Text>;
  return operations.map((op) => (
    <View key={op.id} className="gap-2 rounded-lg border border-border p-3">
      <Text className="font-semibold">
        {project(op.application_id)} · {name(op.application_id)} · {t(op.action)}
      </Text>
      <Text className="text-xs text-muted-foreground" selectable>
        {host(op.snapshot.root_runtime_id)} · {op.id}
      </Text>
      {stale.has(op.id) && (
        <View className="gap-1">
          <Text accessibilityRole="alert" className="text-sm text-muted-foreground">
            {t("receipt_stale", { time: new Date(stale.get(op.id)!).toLocaleString(locale) })}
          </Text>
          <Button variant="outline" onPress={() => void qc.invalidateQueries({ queryKey: applicationKeys.all(ws) })}>
            <Text>{t("retry")}</Text>
          </Button>
        </View>
      )}
      {op.sync_pending && <Text>{t("sync_pending")}</Text>}
      <Text className="text-sm">
        {t(`status.${op.state}`)} · {new Date(op.created_at).toLocaleString(locale)}
      </Text>
      {!!op.error && (
        <Text selectable className="text-sm text-destructive">
          {op.error}
        </Text>
      )}
      {op.steps.length > 0 && (
        <Text className="text-xs text-muted-foreground">
          {t("operation_progress", {
            completed: op.steps.filter((step) => step.state === "completed").length,
            total: op.steps.length,
          })}
        </Text>
      )}
      {op.steps.map((step) => (
        <View key={step.id}>
          <Text className="text-sm">
            {name(step.application_id)} · {host(step.runtime_id)} · {t(`status.${step.state}`)}
          </Text>
          {!!step.error && (
            <Text selectable className="text-sm text-destructive">
              {step.error}
            </Text>
          )}
        </View>
      ))}
      {["queued", "running"].includes(op.state) && (
        <Button
          variant="outline"
          onPress={() =>
            Alert.alert(t("cancel_operation"), t("cancel_operation_help"), [
              { text: t("keep_operation"), style: "cancel" },
              { text: t("cancel_operation"), style: "destructive", onPress: () => cancel.mutate(op) },
            ])
          }
          disabled={cancel.isPending || stale.has(op.id)}
        >
          <Text>{t("cancel_operation")}</Text>
        </Button>
      )}
    </View>
  ));
}
