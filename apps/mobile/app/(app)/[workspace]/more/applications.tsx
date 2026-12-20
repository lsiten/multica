import { useEffect, useState } from "react";
import { Pressable, RefreshControl, ScrollView, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { useQuery } from "@tanstack/react-query";
import { selectApplicationBoard, selectApplicationActivity } from "@multica/core/applications/filters";
import { applicationStatus } from "@multica/core/applications/display";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { TextField } from "@/components/ui/text-field";
import { emptyFilters, useApplicationBoard, useApplicationFilters } from "@/data/queries/applications";
import { projectListOptions } from "@/data/queries/projects";
import { createRequestId } from "@/lib/request-id";
import { useT } from "@/lib/i18n";
import { ApplicationInstances } from "@/components/applications/application-instances";
import { ApplicationActivity } from "@/components/applications/application-activity";

export default function Applications() {
  const { t } = useT("applications");
  const { ws, slug, user, board, refresh, stale } = useApplicationBoard();
  const { projectId, runtimeId } = useLocalSearchParams<{ projectId?: string; runtimeId?: string }>();
  const projects = useQuery(projectListOptions(ws));
  const [search, setSearch] = useState("");
  const [owner] = useState(createRequestId);
  const [view, setView] = useState<"board" | "instances" | "activity">("board");
  const filters = useApplicationFilters((s) => s.filters[owner]) ?? {
    ...emptyFilters,
    projectId: projectId || "all",
    runtimeIds: runtimeId ? [runtimeId] : null,
  };
  useEffect(
    () => () => {
      useApplicationFilters.setState(({ filters }) => {
        const next = { ...filters };
        delete next[owner];
        return { filters: next };
      });
    },
    [owner],
  );
  const data = board.data;
  const selected = data && selectApplicationBoard(data, { ...filters, search });
  return (
    <ScrollView
      className="flex-1 bg-background"
      contentContainerClassName="gap-3 p-4 pb-12"
      keyboardShouldPersistTaps="handled"
      refreshControl={<RefreshControl refreshing={board.isRefetching} onRefresh={() => void refresh()} />}
    >
      <TextField
        accessibilityLabel={t("search")}
        placeholder={t("search")}
        value={search}
        onChangeText={setSearch}
      />
      <View className="flex-row flex-wrap gap-2">
        <Button
          variant="outline"
          onPress={() =>
            slug &&
            router.push({
              pathname: "/[workspace]/more/application-filters",
              params: { workspace: slug, owner, projectId: projectId ?? "", runtimeId: runtimeId ?? "" },
            })
          }
        >
          <Text>{t("status_filter")}</Text>
        </Button>

        <Button
          onPress={() =>
            slug &&
            router.push({
              pathname: "/[workspace]/more/application-editor",
              params: { workspace: slug, projectId: filters.projectId === "all" ? "" : filters.projectId },
            })
          }
        >
          <Text>{t("new")}</Text>
        </Button>
      </View>
      <View className="flex-row flex-wrap gap-2">
        {(["board", "instances", "activity"] as const).map((key) => (
          <Button
            key={key}
            size="sm"
            variant={view === key ? "default" : "outline"}
            onPress={() => setView(key)}
          >
            <Text>{t(key)}</Text>
          </Button>
        ))}
      </View>
      {board.isPaused ? (
        <Text>{t("common:states.offline")}</Text>
      ) : board.isError ? (
        <Button onPress={() => void refresh()}>
          <Text>{t("retry")}</Text>
        </Button>
      ) : null}
      {!data || !selected ? (
        !board.isError && !board.isPaused && <Text>{t("collaboration:loading")}</Text>
      ) : view === "instances" ? (
        <ApplicationInstances
          key={JSON.stringify([ws, user])}
          ws={ws}
          slug={slug}
          board={data}
          instances={selected.instances}
          stale={stale}
          refresh={refresh}
        />
      ) : view === "activity" ? (
        <ApplicationActivity
          ws={ws}
          stale={stale}
          board={{ ...data, operations: selectApplicationActivity(data, { ...filters, search }) }}
        />
      ) : (
        <>
          <Text className="text-sm text-muted-foreground">
            {t("status.running")} {selected.summary.running} · {t("status.unhealthy")}{" "}
            {selected.summary.unhealthy} · {t("status.offline")} {selected.summary.offline}
          </Text>
          {!selected.applications.length && (
            <Text className="py-6 text-center text-muted-foreground">
              {t(data.applications.length ? "no_matches" : "empty")}
            </Text>
          )}
          {selected.applications.map((app) => {
            const state = applicationStatus(app, data.applications, selected.scopedInstances);
            return (
              <Pressable
                key={app.id}
                accessibilityRole="button"
                className="gap-1 border-t border-border py-3 active:bg-secondary"
                onPress={() =>
                  slug &&
                  router.push({
                    pathname: "/[workspace]/more/application/[id]",
                    params: { workspace: slug, id: app.id },
                  })
                }
              >
                <View className="flex-row items-center gap-3">
                  <Text className="flex-1 font-semibold" numberOfLines={2}>
                    {app.name}
                  </Text>
                  <Text className="text-sm text-muted-foreground">{t(`status.${state}`)}</Text>
                </View>
                <Text numberOfLines={1} className="text-sm text-muted-foreground">
                  {projects.data?.find((p) => p.id === app.project_id)?.title} · {t(app.kind)} ·{" "}
                  {t("revision")} {app.revision}
                </Text>
                {!!app.description && (
                  <Text numberOfLines={3} className="text-sm">
                    {app.description}
                  </Text>
                )}
              </Pressable>
            );
          })}
        </>
      )}
    </ScrollView>
  );
}
