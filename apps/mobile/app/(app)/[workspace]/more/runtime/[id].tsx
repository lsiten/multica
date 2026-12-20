import { RefreshControl, ScrollView, View } from "react-native";
import { Stack, router } from "expo-router";
import { useQuery } from "@tanstack/react-query";
import { runtimeDisplayLabel } from "@multica/core/runtimes/display";
import { voiceHostPhase } from "@multica/core/voice/destination";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { api } from "@/data/api";
import { useRuntimeAccess } from "@/data/queries/runtime-access";
import { useT } from "@/lib/i18n";

export default function RuntimeDetails() {
  const { t } = useT("runtime");
  const { host, ws, id, slug, userId, online, usable, owned, loading, supports, refresh } =
    useRuntimeAccess();
  const blocked = host && voiceHostPhase(host, "auto");
  const status = useQuery({
    queryKey: ["voice", ws, userId, id, host?.daemon_id],
    queryFn: ({ signal }) => api.getRuntimeVoiceStatus(ws, id, signal),
    enabled: online && usable && !blocked,
    retry: false,
    refetchInterval: (q) =>
      ["busy", "downloading", "loading"].includes(q.state.data?.phase ?? "") ? 4000 : false,
  });
  if (!host || !slug)
    return (
      <View className="flex-1 justify-center gap-3 bg-background p-4">
        <Text>{t(loading ? "collaboration:loading" : "collaboration:unknown")}</Text>
        {!loading && (
          <Button onPress={() => void refresh()}>
            <Text>{t("collaboration:retry")}</Text>
          </Button>
        )}
      </View>
    );
  const phase = blocked || (status.isError || !usable ? "unavailable" : (status.data?.phase ?? "pending"));
  const open = (page: "environment" | "devices" | "screen" | "sandbox") =>
    router.push({ pathname: `/[workspace]/more/runtime/${page}`, params: { workspace: slug, id } });
  return (
    <ScrollView
      className="flex-1 bg-background"
      refreshControl={
        <RefreshControl
          refreshing={status.isRefetching}
          onRefresh={() => {
            void refresh();
            if (usable && !blocked) void status.refetch();
          }}
        />
      }
      contentContainerClassName="gap-4 p-4 pb-12"
    >
      <Stack.Screen options={{ title: runtimeDisplayLabel(host) }} />
      <Text className="text-lg font-semibold">{runtimeDisplayLabel(host)}</Text>
      <Text className="text-sm text-muted-foreground">
        {t(online ? "environments.online" : "environments.offline")} · {host.provider} ·{" "}
        {t(owned ? "ownHost" : "sharedHost")}
      </Text>
      <Text className="text-xs text-muted-foreground" selectable>
        {id}
      </Text>
      {typeof host.metadata.cli_version === "string" && (
        <Text>
          {t("environments.multica_version")} · {host.metadata.cli_version}
        </Text>
      )}
      {typeof host.metadata.version === "string" && (
        <Text>
          {t("environments.agent_version")} · {host.metadata.version}
        </Text>
      )}
      <View className="gap-2 rounded-lg border border-border p-3">
        <Text className="font-semibold">{t("collaboration:voice.title")}</Text>
        <Text className="text-sm">
          {t(`collaboration:voice.status.${phase}`)}{" "}
          {status.data?.percent != null ? status.data.percent + "%" : ""}
        </Text>
        {!!status.data?.languages?.length && (
          <Text className="text-sm text-muted-foreground">{status.data.languages.join(" · ")}</Text>
        )}
        <Button variant="outline" onPress={() => router.push(`/${slug}/more/settings/voice`)}>
          <Text>{t("collaboration:voice.order")}</Text>
        </Button>
      </View>
      {supports("screen-mirror-video-v2") && (
        <Button onPress={() => open("screen")} disabled={!online || !usable}>
          <Text>{t("screen")}</Text>
        </Button>
      )}
      <Button
        variant="outline"
        onPress={() =>
          router.push({ pathname: "/[workspace]/more/agents", params: { workspace: slug, runtimeId: id } })
        }
      >
        <Text>{t("navigation:more_menu.agents")}</Text>
      </Button>
      <Button
        variant="outline"
        onPress={() =>
          router.push({
            pathname: "/[workspace]/more/applications",
            params: { workspace: slug, runtimeId: id },
          })
        }
      >
        <Text>{t("navigation:more_menu.applications")}</Text>
      </Button>
      {owned && (
        <>
          <Button variant="outline" disabled={!online} onPress={() => open("environment")}>
            <Text>{t("environments.title")}</Text>
          </Button>
          <Button variant="outline" disabled={!online} onPress={() => open("sandbox")}>
            <Text>{t("sandbox_testing.title")}</Text>
          </Button>
          <Button variant="outline" onPress={() => open("devices")}>
            <Text>{t("test_devices.title")}</Text>
          </Button>
          {!online && (
            <Text className="text-sm text-muted-foreground">{t("environments.runtime_offline")}</Text>
          )}
        </>
      )}
    </ScrollView>
  );
}
