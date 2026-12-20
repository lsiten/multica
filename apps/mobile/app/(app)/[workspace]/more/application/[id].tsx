import { useState } from "react";
import { Alert, RefreshControl, ScrollView, View } from "react-native";
import { router, Stack, useLocalSearchParams } from "expo-router";
import { useMutation, useQuery } from "@tanstack/react-query";
import { applicationServiceIds } from "@multica/core/applications/display";
import { runtimeDisplayLabel } from "@multica/core/runtimes/display";
import { ApplicationActivity } from "@/components/applications/application-activity";
import { ApplicationHistory } from "@/components/applications/application-history";
import { InstanceCard, operate } from "@/components/applications/application-instance";
import { ApplicationLogs } from "@/components/applications/application-logs";
import { Text } from "@/components/ui/text";
import { Button } from "@/components/ui/button";
import { api } from "@/data/api";
import { useApplicationBoard } from "@/data/queries/applications";
import { runtimeListOptions } from "@/data/queries/runtimes";
import { projectListOptions } from "@/data/queries/projects";
import { useT } from "@/lib/i18n";

const tabs = ["instances", "activity", "configuration", "revision_history", "logs"] as const;
export default function ApplicationDetail() {
  const { t } = useT("applications");
  const { id } = useLocalSearchParams<{ id: string }>();
  const { ws, slug, board, refresh, stale } = useApplicationBoard();
  const [tab, setTab] = useState<(typeof tabs)[number]>("instances");
  const [logs, setLogs] = useState<string>();
  const hosts = useQuery(runtimeListOptions(ws));
  const projects = useQuery(projectListOptions(ws));
  const data = board.data;
  const app = data?.applications.find((candidate) => candidate.id === id);
  const remove = useMutation({
    mutationFn: (revision: number) => api.deleteApplication(ws, id, revision),
    onSuccess: () => router.back(),
    onSettled: () => refresh(),
    onError: () => Alert.alert(t("collaboration:saveFailed"), t("delete_help")),
  });
  if (!app || !data || !slug)
    return (
      <View className="flex-1 gap-4 bg-background p-4">
        <Text>{t(board.isPending ? "collaboration:loading" : "load_failed")}</Text>
        {!board.isPending && (
          <Button onPress={() => void refresh()}>
            <Text>{t("retry")}</Text>
          </Button>
        )}
      </View>
    );
  const ids = applicationServiceIds(app, data.applications);
  const instances = data.instances.filter((instance) => ids.has(instance.application_id));
  const current = instances.find((instance) => instance.id === logs) ?? (!logs ? instances[0] : undefined);
  const name = (id: string) => data.applications.find((a) => a.id === id)?.name ?? id;
  const host = (id: string) => {
    const item = hosts.data?.find((r) => r.id === id);
    return item ? runtimeDisplayLabel(item) : String(t("unknown"));
  };
  return (
    <ScrollView
      className="flex-1 bg-background"
      contentContainerClassName="gap-4 p-4 pb-12"
      keyboardShouldPersistTaps="handled"
      refreshControl={<RefreshControl refreshing={board.isRefetching} onRefresh={() => void refresh()} />}
    >
      <Stack.Screen options={{ title: app.name }} />
      <Text className="text-sm text-muted-foreground">
        {projects.data?.find((p) => p.id === app.project_id)?.title} · {t(app.kind)} · {t("revision")}{" "}
        {app.revision}
      </Text>
      {!!app.description && <Text>{app.description}</Text>}
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerClassName="gap-2">
        {tabs.map((item) => (
          <Button
            key={item}
            variant={item === tab ? "secondary" : "ghost"}
            accessibilityState={{ selected: item === tab }}
            onPress={() => setTab(item)}
          >
            <Text>{t(item)}</Text>
          </Button>
        ))}
      </ScrollView>
      {tab === "instances" && (
        <>
          <View className="flex-row flex-wrap gap-2">
            <Button onPress={() => operate(slug, app, "start")}>
              <Text>{t(app.config.mode === "external" ? "check_service" : "start")}</Text>
            </Button>
            {app.kind === "composition" &&
              (["stop", "restart"] as const).map((action) => (
                <Button key={action} variant="outline" onPress={() => operate(slug, app, action)}>
                  <Text>{t(action)}</Text>
                </Button>
              ))}
          </View>
          {!instances.length && <Text className="text-muted-foreground">{t("no_instances")}</Text>}
          {instances.map((instance) => {
            const service = data.applications.find((item) => item.id === instance.application_id);
            return (
              service && (
                <InstanceCard
                  key={instance.id}
                  slug={slug}
                  app={service}
                  board={data}
                  instance={instance}
                  runtime={host(instance.runtime_id)}
                  logs={() => {
                    setLogs(instance.id);
                    setTab("logs");
                  }}
                />
              )
            );
          })}
        </>
      )}
      {tab === "activity" && <ApplicationActivity stale={stale} board={data} ws={ws} id={app.id} />}
      {tab === "revision_history" && <ApplicationHistory app={app} instances={data.instances} />}
      {tab === "logs" && (
        <>
          {instances.map((entry) => (
            <Button
              key={entry.id}
              variant={current?.id === entry.id ? "secondary" : "outline"}
              onPress={() => setLogs(entry.id)}
            >
              <Text numberOfLines={1}>
                {name(entry.application_id)} · {host(entry.runtime_id)}
              </Text>
            </Button>
          ))}
          {current ? (
            <ApplicationLogs key={current.id} instance={current} />
          ) : (
            <Text>{t("no_instances")}</Text>
          )}
        </>
      )}
      {tab === "configuration" && (
        <>
          <Text>
            {t("mode")} · {t(app.config.mode)}
          </Text>
          <Text selectable>
            {t("work_dir")} · {app.config.work_dir || "—"}
          </Text>
          <Text selectable>
            {t("port")} · {app.config.port} {app.config.entry_path}
          </Text>
          <Text>
            {t("health")} · {app.config.health.kind}
          </Text>
          <Text accessibilityRole="header" className="font-semibold">
            {t("orchestration")}
          </Text>
          {!app.relations.length && (
            <Text className="text-sm text-muted-foreground">{t("no_relations")}</Text>
          )}
          {app.relations.map((r) => (
            <Button
              key={r.type + r.target_id}
              variant="outline"
              onPress={() =>
                router.push({
                  pathname: "/[workspace]/more/application/[id]",
                  params: { workspace: slug, id: r.target_id },
                })
              }
            >
              <Text numberOfLines={1}>
                {t(r.type)} · {name(r.target_id)}
              </Text>
            </Button>
          ))}
          <Button
            onPress={() =>
              router.push({
                pathname: "/[workspace]/more/application-editor",
                params: { workspace: slug, id: app.id },
              })
            }
          >
            <Text>{t("edit")}</Text>
          </Button>
          <Button
            variant="destructive"
            disabled={remove.isPending}
            onPress={() =>
              Alert.alert(t("delete"), t("delete_help"), [
                { text: t("cancel"), style: "cancel" },
                { text: t("delete"), style: "destructive", onPress: () => remove.mutate(app.revision) },
              ])
            }
          >
            <Text>{t("delete")}</Text>
          </Button>
        </>
      )}
    </ScrollView>
  );
}
