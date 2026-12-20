import { useState } from "react";
import { Alert, RefreshControl, ScrollView, View } from "react-native";
import { router } from "expo-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Text } from "@/components/ui/text";
import { Button } from "@/components/ui/button";
import { TextField } from "@/components/ui/text-field";
import { useRuntimeAccess } from "@/data/queries/runtime-access";
import { deviceKey, deviceOptions } from "@/data/queries/test-devices";
import { api } from "@/data/api";
import { useLocale, useT } from "@/lib/i18n";

export default function TestDevices() {
  const { ws, slug, id, owned, online, member } = useRuntimeAccess();
  const { t } = useT("runtime");
  const locale = useLocale();
  const client = useQueryClient();
  const devices = useQuery({ ...deviceOptions(ws), enabled: member });
  const [search, setSearch] = useState("");
  const [kind, setKind] = useState("");
  const [platform, setPlatform] = useState("");
  const scan = useMutation({
    mutationFn: () => api.testDevices(ws, undefined, { discover: id }),
    onSettled: () => client.invalidateQueries({ queryKey: deviceKey(ws) }),
    onError: () => Alert.alert(t("collaboration:failed")),
  });
  const list = member ? (devices.data ?? []).filter((item) => !id || item.runtime_id === id) : [];
  const visible = list.filter(
    (item) =>
      (!platform || item.platform === platform) &&
      (!kind || item.kind === kind) &&
      [item.name, item.runtime_name].some((value) =>
        value.toLowerCase().includes(search.trim().toLowerCase()),
      ),
  );
  return (
    <ScrollView
      className="flex-1 bg-background"
      contentContainerClassName="gap-3 p-4 pb-12"
      refreshControl={
        <RefreshControl refreshing={devices.isRefetching} onRefresh={() => void devices.refetch()} />
      }
    >
      <TextField
        value={search}
        onChangeText={setSearch}
        accessibilityLabel={t("collaboration:search")}
        placeholder={t("collaboration:search")}
      />
      {owned && (
        <Button disabled={!online || scan.isPending} onPress={() => scan.mutate()}>
          <Text>{t(scan.isPending ? "test_devices.scanning" : "test_devices.scan")}</Text>
        </Button>
      )}
      {!id && (
        <Button variant="outline" onPress={() => slug && router.push(`/${slug}/more/runtimes`)}>
          <Text>{t("test_devices.manage_hosts")}</Text>
        </Button>
      )}
      <View className="flex-row flex-wrap gap-2">
        {["", ...new Set(list.map((item) => item.platform))].map((value) => (
          <Button
            size="sm"
            key={value}
            variant={platform === value ? "default" : "outline"}
            onPress={() => setPlatform(value)}
          >
            <Text>{value || t("test_devices.all_platforms")}</Text>
          </Button>
        ))}
      </View>
      <View className="flex-row flex-wrap gap-2">
        {["", ...new Set(list.map((item) => item.kind))].map((value) => (
          <Button
            size="sm"
            key={value}
            variant={kind === value ? "default" : "outline"}
            onPress={() => setKind(value)}
          >
            <Text>{t(value ? `test_devices.kind.${value}` : "test_devices.all_types")}</Text>
          </Button>
        ))}
      </View>
      {devices.isError ? (
        <Button onPress={() => void devices.refetch()}>
          <Text>{t("collaboration:retry")}</Text>
        </Button>
      ) : devices.isLoading ? (
        <Text>{t("test_devices.loading")}</Text>
      ) : !visible.length ? (
        <Text>{t("test_devices.empty")}</Text>
      ) : (
        [true, false].map((registered) => {
          const group = visible.filter((item) => item.registered === registered);
          return group.length ? (
            <View key={String(registered)} className="gap-3">
              <Text className="font-semibold">
                {t(registered ? "test_devices.added" : "test_devices.available")}
              </Text>
              {group.map((item) => (
                <View key={item.id} className="gap-1 border-t border-border py-3">
                  <Text className="font-semibold">{item.name}</Text>
                  <Text className="text-sm">
                    {item.runtime_name} · {item.platform} · {t(`test_devices.kind.${item.kind}`)}
                  </Text>
                  <Text className="text-xs text-muted-foreground">
                    {t(item.busy ? "test_devices.busy" : `test_devices.presence.${item.presence}`)}
                  </Text>
                  {!!item.last_online_at && (
                    <Text className="text-xs text-muted-foreground">
                      {t("test_devices.last_online", {
                        time: new Date(item.last_online_at).toLocaleString(locale),
                      })}
                    </Text>
                  )}
                  {!item.driver_ready && (
                    <Text className="text-xs text-muted-foreground">{t("test_devices.driver_pending")}</Text>
                  )}
                  {item.can_manage && (
                    <Button
                      variant="outline"
                      className="mt-2"
                      disabled={scan.isPending}
                      onPress={() =>
                        slug &&
                        router.push({
                          pathname: "/[workspace]/more/runtime/device",
                          params: { workspace: slug, device: item.id },
                        })
                      }
                    >
                      <Text>{t(registered ? "test_devices.manage" : "test_devices.add")}</Text>
                    </Button>
                  )}
                </View>
              ))}
            </View>
          ) : null;
        })
      )}
    </ScrollView>
  );
}
