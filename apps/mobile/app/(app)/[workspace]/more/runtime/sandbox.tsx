import { useState } from "react";
import { Alert, ScrollView, View } from "react-native";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  SandboxTestCommand,
  SandboxTestEnvironment,
} from "@multica/core/types/sandbox-test-environment";
import { Text } from "@/components/ui/text";
import { TextField } from "@/components/ui/text-field";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { useRuntimeAccess } from "@/data/queries/runtime-access";
import { deviceKey } from "@/data/queries/test-devices";
import { api } from "@/data/api";
import { useLocale, useT } from "@/lib/i18n";

export default function Sandbox() {
  const { ws, id, userId, owned, online, loading } = useRuntimeAccess();
  const { t } = useT("runtime");
  const locale = useLocale();
  const client = useQueryClient();
  const key = ["sandbox", ws, userId, id];
  const [version, setVersion] = useState(0);
  const query = useQuery({
    queryKey: key,
    enabled: owned && online,
    retry: false,
    queryFn: ({ signal }) => api.sandboxStatus(ws, id, { action: "sandbox_status" }, signal),
    refetchInterval: (q) =>
      q.state.data?.install === "running" || q.state.data?.device_setup?.status === "running" ? 3000 : false,
  });
  const mutate = useMutation({
    gcTime: 0,
    mutationFn: (command: SandboxTestCommand) => api.sandboxStatus(ws, id, command),
    onMutate: () => client.cancelQueries({ queryKey: key }),
    onSuccess: (status, command) => {
      client.setQueryData(key, status);
      if (command.action === "sandbox_configure" || command.action === "sandbox_install")
        setVersion((v) => v + 1);
      void client.invalidateQueries({ queryKey: deviceKey(ws) });
    },
    onError: () => {
      Alert.alert(t("collaboration:saveFailed"));
      void query.refetch();
    },
  });
  const data = query.data;
  if (!owned || !online || !data || query.isError)
    return (
      <View className="flex-1 gap-3 bg-background p-4">
        <Text>
          {t(
            loading || query.isLoading
              ? "collaboration:loading"
              : !owned
                ? "ownerOnly"
                : !online
                  ? "environments.runtime_offline"
                  : "collaboration:failed",
          )}
        </Text>
        {query.isError && (
          <Button onPress={() => void query.refetch()}>
            <Text>{t("collaboration:retry")}</Text>
          </Button>
        )}
      </View>
    );
  const busy = mutate.isPending || data.install === "running" || data.device_setup?.status === "running";
  const confirm = (title: string, description: string, command: SandboxTestCommand) =>
    Alert.alert(title, description, [
      { text: t("collaboration:cancel"), style: "cancel" },
      { text: t("collaboration:confirm"), onPress: () => mutate.mutate(command) },
    ]);
  return (
    <ScrollView
      className="flex-1 bg-background"
      contentContainerClassName="gap-3 p-4 pb-12"
      keyboardShouldPersistTaps="handled"
    >
      <Text className="font-semibold">
        {data.os} · {data.architecture}
      </Text>
      {(
        [
          ["docker_engine", data.docker],
          ["open_sandbox", data.open_sandbox],
          ["web_e2e", data.e2e],
        ] as const
      ).map(([label, value]) => (
        <Text key={label} className="text-sm">
          {t(`sandbox_testing.${label}`)} · {t(`sandbox_testing.status.${value}`)}
        </Text>
      ))}
      {!!data.checked_at && (
        <Text className="text-xs text-muted-foreground">
          {t("sandbox_testing.last_check")} · {new Date(data.checked_at).toLocaleString(locale)}
        </Text>
      )}
      {(data.managed || !data.endpoint) &&
        !!data.docker_memory_bytes &&
        data.docker_memory_bytes < 1536 * 1024 * 1024 && (
          <Text className="text-sm text-warning">{t("sandbox_testing.low_memory")}</Text>
        )}
      {data.install === "running" && <Text>{t("sandbox_testing.installing")}</Text>}
      {!!data.install_error && <Text className="text-sm text-destructive">{data.install_error}</Text>}
      <View className="flex-row flex-wrap gap-2">
        <Button variant="outline" disabled={busy || query.isFetching} onPress={() => void query.refetch()}>
          <Text>{t("sandbox_testing.detect")}</Text>
        </Button>
        {data.open_sandbox === "ready" && !data.e2e_disabled && (
          <Button
            variant="outline"
            disabled={busy}
            onPress={() => mutate.mutate({ action: "sandbox_check" })}
          >
            <Text>{t("sandbox_testing.check")}</Text>
          </Button>
        )}
        {(data.managed || !data.endpoint) &&
          (data.docker === "ready" || data.os === "linux" || data.os === "darwin") &&
          data.open_sandbox !== "ready" && (
            <Button
              disabled={busy}
              onPress={() =>
                confirm(t("sandbox_testing.install"), t("sandbox_testing.install_description"), {
                  action: "sandbox_install",
                })
              }
            >
              <Text>{t("sandbox_testing.install")}</Text>
            </Button>
          )}
      </View>
      <Configuration
        key={JSON.stringify([ws, id, version])}
        status={data}
        busy={busy}
        onSave={mutate.mutate}
      />
      <Text accessibilityRole="header" className="font-semibold">
        {t("device_environment.drivers")}
      </Text>
      {!!data.device_setup?.error && (
        <Text className="text-sm text-destructive">{data.device_setup.error}</Text>
      )}
      {data.device_dependencies.map((entry) => {
        const { dependency } = entry;
        const label: string = t(`device_environment.dependencies.${dependency}`);
        const installed = entry.status === "installed";
        return (
          <View key={dependency} className="gap-2 border-t border-border py-2">
            <Text>
              {label} · {t(`device_environment.status.${entry.status}`)}
            </Text>
            {data.device_setup?.status === "running" && data.device_setup.dependency === dependency && (
              <Text>{t("device_environment.installing", { dependency: label })}</Text>
            )}
            {entry.permissions && (
              <Button
                variant="outline"
                disabled={busy}
                onPress={() => mutate.mutate({ action: "device_desktop_permissions" })}
              >
                <Text>{t("device_environment.permissions")}</Text>
              </Button>
            )}
            {entry.can_install && dependency !== "xcode" && dependency !== "android_sdk" && (
              <Button
                disabled={busy}
                variant="outline"
                onPress={() =>
                  confirm(
                    label,
                    t(
                      installed
                        ? "device_environment.start_description"
                        : dependency === "mobile" || dependency.startsWith("appium_")
                          ? "device_environment.install_description"
                          : "device_environment.download_description",
                    ),
                    { action: "device_install", dependency },
                  )
                }
              >
                <Text>{t(installed ? "device_environment.start" : "device_environment.install")}</Text>
              </Button>
            )}
          </View>
        );
      })}
    </ScrollView>
  );
}

function Configuration({
  status,
  busy,
  onSave,
}: {
  status: SandboxTestEnvironment;
  busy: boolean;
  onSave: (data: SandboxTestCommand) => void;
}) {
  const { t } = useT("runtime");
  const [endpoint, setEndpoint] = useState(status.endpoint ?? "");
  const [image, setImage] = useState(status.e2e_image ?? "");
  const [token, setToken] = useState("");
  const [origins, setOrigins] = useState(status.web_origins.join(", "));
  const [proxy, setProxy] = useState(status.use_server_proxy);
  const [disabled, setDisabled] = useState(status.disabled);
  const [e2e, setE2e] = useState(status.e2e_disabled);
  const field = (key: string, value: string, onChangeText: (text: string) => void, secret = false) => (
    <View className="gap-1">
      <Text className="text-sm">{t(key)}</Text>
      <TextField
        accessibilityLabel={t(key)}
        value={value}
        autoCapitalize="none"
        autoCorrect={false}
        editable={!busy}
        onChangeText={onChangeText}
        secureTextEntry={secret}
      />
    </View>
  );
  const toggle = (key: string, value: boolean, update: (value: boolean) => void) => (
    <View className="min-h-11 flex-row items-center justify-between gap-3">
      <Text className="flex-1 text-sm">{t(key)}</Text>
      <Switch checked={value} onCheckedChange={update} accessibilityLabel={t(key)} disabled={busy} />
    </View>
  );
  return (
    <>
      {field("sandbox_testing.endpoint", endpoint, setEndpoint)}
      {field("sandbox_testing.image", image, setImage)}
      {field(
        status.has_api_key ? "sandbox_testing.replace_key" : "sandbox_testing.api_key",
        token,
        setToken,
        true,
      )}
      {field("sandbox_testing.web_origins", origins, setOrigins)}
      {toggle("sandbox_testing.use_server_proxy", proxy, setProxy)}
      {toggle("sandbox_testing.disabled", disabled, setDisabled)}
      {toggle("sandbox_testing.disable_e2e", e2e, setE2e)}
      <Button
        disabled={busy}
        onPress={() =>
          onSave({
            action: "sandbox_configure",
            sandbox: {
              endpoint: endpoint.trim(),
              image: image.trim(),
              api_key: token || undefined,
              use_server_proxy: proxy,
              disabled,
              e2e_disabled: e2e,
              web_origins: origins
                .split(",")
                .map((origin) => origin.trim())
                .filter(Boolean),
            },
          })
        }
      >
        <Text>{t("collaboration:save")}</Text>
      </Button>
    </>
  );
}
