import { useState } from "react";
import { Pressable, RefreshControl, ScrollView, View } from "react-native";
import { useQuery } from "@tanstack/react-query";
import { router } from "expo-router";
import { runtimeDisplayLabel } from "@multica/core/runtimes/display";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { TextField } from "@/components/ui/text-field";
import { useWorkspaceAccess } from "@/data/queries/workspace-access";
import { runtimeListOptions } from "@/data/queries/runtimes";
import { useT } from "@/lib/i18n";

export default function Runtimes() {
  const { t } = useT("runtime");
  const { slug, ws, member, userId, loading } = useWorkspaceAccess();
  const [query, setQuery] = useState("");
  const list = useQuery({ ...runtimeListOptions(ws), enabled: member, refetchInterval: 15000 });
  const hosts = new Map<string, NonNullable<typeof list.data>>();
  for (const host of list.data ?? []) {
    if (
      host.workspace_id !== ws ||
      !runtimeDisplayLabel(host).toLowerCase().includes(query.trim().toLowerCase())
    )
      continue;
    const key = JSON.stringify([host.owner_id, host.runtime_mode, host.daemon_id || host.id]);
    const items = hosts.get(key) ?? [];
    items.push(host);
    hosts.set(key, items);
  }
  if (!member)
    return <Text className="p-4">{t(loading ? "collaboration:loading" : "collaboration:unknown")}</Text>;
  return (
    <ScrollView
      className="flex-1 bg-background"
      contentContainerClassName="gap-4 p-4 pb-12"
      refreshControl={<RefreshControl refreshing={list.isRefetching} onRefresh={() => void list.refetch()} />}
    >
      <TextField
        value={query}
        onChangeText={setQuery}
        placeholder={t("collaboration:search")}
        accessibilityLabel={t("collaboration:search")}
      />
      <Button variant="outline" onPress={() => slug && router.push(`/${slug}/more/runtime/devices`)}>
        <Text>{t("test_devices.title")}</Text>
      </Button>
      {list.isError ? (
        <Button onPress={() => void list.refetch()}>
          <Text>{t("collaboration:retry")}</Text>
        </Button>
      ) : list.isLoading ? (
        <Text>{t("collaboration:loading")}</Text>
      ) : !hosts.size ? (
        <Text>{t("collaboration:empty")}</Text>
      ) : (
        Array.from(hosts.entries()).map(([key, items]) => (
          <View key={key} className="gap-2 rounded-lg border border-border p-3">
            <Text className="text-xs text-muted-foreground">
              {items[0]?.owner_id === userId ? t("ownHost") : t("sharedHost")} ·{" "}
              {items[0]?.daemon_id?.slice(0, 8) ?? t("environments.not_reported")}
            </Text>
            {items.map((item) => (
              <Pressable
                key={item.id}
                accessibilityRole="button"
                onPress={() =>
                  slug &&
                  router.push({
                    pathname: "/[workspace]/more/runtime/[id]",
                    params: { id: item.id, workspace: slug },
                  })
                }
                className="min-h-12 flex-row items-center gap-3 border-t border-border py-2 active:bg-secondary"
              >
                <Text numberOfLines={2} className="flex-1 font-medium">
                  {runtimeDisplayLabel(item)}
                </Text>
                <Text className="text-sm text-muted-foreground">{t(`environments.${item.status}`)}</Text>
              </Pressable>
            ))}
          </View>
        ))
      )}
    </ScrollView>
  );
}
