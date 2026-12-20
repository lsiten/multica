import { useDraftGuard } from "@/lib/use-draft-guard";
import { useState } from "react";
import { Alert, ScrollView, View } from "react-native";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  MirrorNetworkSettings,
  UpdateMirrorNetworkRequest,
  MirrorNetworkMode,
} from "@multica/core/types/mirror";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Text } from "@/components/ui/text";
import { TextField } from "@/components/ui/text-field";
import { AutosizeTextArea } from "@/components/ui/autosize-textarea";
import { api } from "@/data/api";
import { useWorkspaceAccess } from "@/data/queries/workspace-access";
import { useLocale, useT } from "@/lib/i18n";

const networkKey = (ws: string, user: string | null) => ["mirror-network", ws, user] as const;
export default function MirrorNetwork() {
  const { t } = useT("runtime");
  const { ws, admin, member, userId } = useWorkspaceAccess();
  const [logs, setLogs] = useState(false);
  const network = useQuery({
    queryKey: networkKey(ws, userId),
    queryFn: ({ signal }) => api.mirrorNetwork(ws, signal),
    enabled: member,
    retry: false,
    gcTime: 0,
  });
  const settings = network.data;
  return (
    <ScrollView
      className="flex-1 bg-background"
      contentContainerClassName="gap-4 p-4 pb-12"
      keyboardShouldPersistTaps="handled"
    >
      <View className="flex-row gap-2">
        <Button variant={logs ? "outline" : "default"} onPress={() => setLogs(false)}>
          <Text>{t("mirror_network.subtab_network")}</Text>
        </Button>
        <Button variant={logs ? "default" : "outline"} onPress={() => setLogs(true)}>
          <Text>{t("mirror_network.subtab_log")}</Text>
        </Button>
      </View>
      {!member || (network.isError && !settings) ? (
        <Button variant="outline" disabled={!member} onPress={() => void network.refetch()}>
          <Text>{t("collaboration:retry")}</Text>
        </Button>
      ) : !settings ? (
        <Text>{t("collaboration:loading")}</Text>
      ) : (
        <>
        {logs && <MirrorLog ws={ws} user={userId} admin={admin} />}
        <View className={logs ? "hidden" : "gap-4"}>
        <NetworkEditor
          key={JSON.stringify([ws, userId, settings.can_manage, settings.locked, admin])}
          ws={ws}
          user={userId}
          settings={settings}
          admin={admin}
        />
        </View>
        </>
      )}
    </ScrollView>
  );
}

function NetworkEditor({
  ws,
  user,
  settings,
  admin,
}: {
  ws: string;
  user: string | null;
  settings: MirrorNetworkSettings;
  admin: boolean;
}) {
  const { t } = useT("runtime");
  const client = useQueryClient();
  const [mode, setMode] = useState<MirrorNetworkMode>(settings.mode);
  const [policy, setPolicy] = useState(settings.transport_policy);
  const [notify, setNotify] = useState(settings.viewer_notifications_enabled);
  const [keyId, setKeyId] = useState("");
  const [token, setToken] = useState("");
  const drafts = (value: MirrorNetworkSettings) =>
    value.custom.map((row) => ({
      urls: row.urls.join("\n"),
      username: row.username ?? "",
      password: "",
      hasCredential: row.has_credential,
    }));
  const [servers, setServers] = useState(() => drafts(settings));
  const update = useMutation({
    mutationFn: (input: UpdateMirrorNetworkRequest) => api.mirrorNetwork(ws, undefined, input),
    gcTime: 0,
    onMutate: () => client.cancelQueries({ queryKey: networkKey(ws, user) }),
    onSuccess: (value) => {
      client.setQueryData(networkKey(ws, user), value);
      setToken("");
      setKeyId("");
      setMode(value.mode);
      setPolicy(value.transport_policy);
      setNotify(value.viewer_notifications_enabled);
      setServers(drafts(value));
      Alert.alert(t("mirror_network.saved"));
    },
    onError: () => {
      Alert.alert(t("mirror_network.errors.save"));
      void client.invalidateQueries({ queryKey: networkKey(ws, user) });
    },
  });
  const locked = !admin || settings.locked || !settings.can_manage;
  const dirty=!locked && (mode!==settings.mode || policy!==settings.transport_policy ||
    notify!==settings.viewer_notifications_enabled || !!keyId || !!token ||
    JSON.stringify(servers)!==JSON.stringify(drafts(settings)));
  useDraftGuard(dirty,update.isPending,t("collaboration:discardSettings"));
  const disabled = locked || update.isPending;
  const save = (remove = false) => {
    if (disabled) return;
    const custom = servers
      .map((server) => ({
        urls: server.urls
          .split(/[\n,]/)
          .map((url) => url.trim())
          .filter(Boolean),
        username: server.username.trim() || undefined,
        credential: server.password || undefined,
      }))
      .filter((server) => server.urls.length);
    if (mode === "custom" && !custom.some((server) => server.urls.some((url) => /^turns?:/i.test(url)))) {
      Alert.alert(t("mirror_network.errors.requires_turn"));
      return;
    }
    update.mutate({
      mode,
      transport_policy: policy,
      viewer_notifications_enabled: notify,
      servers: mode === "custom" ? custom : undefined,
      cloudflare: remove
        ? { remove: true }
        : mode === "builtin" && (keyId.trim() || token)
          ? { key_id: keyId.trim() || undefined, api_token: token || undefined }
          : undefined,
    });
  };
  const change = (index: number, patch: Partial<(typeof servers)[number]>) =>
    setServers((rows) => rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  return (
    <>
      <Text className="font-semibold">
        {t("mirror_network.active_source")} · {t(`mirror_network.sources.${settings.source}`)}
      </Text>
      <Text className="text-sm text-muted-foreground">
        {t(settings.turn_configured ? "mirror_network.turn_ready" : "mirror_network.turn_missing")}
      </Text>
      {settings.locked && (
        <Text className="text-sm text-muted-foreground">{t("mirror_network.locked_description")}</Text>
      )}
      <Text accessibilityRole="header" className="font-semibold">
        {t("mirror_network.mode_title")}
      </Text>
      {(["builtin", "custom", "disabled"] as const).map((value) => (
        <Button
          variant={mode === value ? "default" : "outline"}
          disabled={disabled}
          key={value}
          accessibilityState={{ selected: mode === value }}
          onPress={() => setMode(value)}
        >
          <Text>{t(`mirror_network.modes.${value}_label`)}</Text>
        </Button>
      ))}
      <Text className="text-sm text-muted-foreground">{t(`mirror_network.modes.${mode}_description`)}</Text>
      {mode === "builtin" && (
        <>
          <Text className="font-semibold">{t("mirror_network.cloudflare.status_label")}</Text>
          <Text className="text-sm">
            {t(
              !settings.cloudflare.available
                ? "mirror_network.cloudflare.status_unset"
                : settings.cloudflare.healthy
                  ? "mirror_network.cloudflare.status_healthy"
                  : "mirror_network.cloudflare.status_pending",
            )}
          </Text>
          {!locked && (
            <>
              <TextField
                accessibilityLabel={t("mirror_network.cloudflare.key_id")}
                placeholder={t("mirror_network.cloudflare.key_id")}
                value={keyId}
                editable={!disabled}
                onChangeText={setKeyId}
                autoCapitalize="none"
                autoCorrect={false}
              />
              <TextField
                accessibilityLabel={t("mirror_network.cloudflare.api_token")}
                secureTextEntry
                value={token}
                editable={!disabled}
                onChangeText={setToken}
                placeholder={t(
                  settings.cloudflare.has_api_token
                    ? "mirror_network.cloudflare.token_saved"
                    : "mirror_network.cloudflare.api_token",
                )}
                autoCapitalize="none"
                autoCorrect={false}
              />
              {settings.cloudflare.has_api_token && (
                <Button
                  variant="outline"
                  disabled={disabled}
                  onPress={() =>
                    Alert.alert(t("mirror_network.cloudflare.remove"), undefined, [
                      { text: t("collaboration:cancel"), style: "cancel" },
                      { text: t("collaboration:remove"), style: "destructive", onPress: () => save(true) },
                    ])
                  }
                >
                  <Text>{t("mirror_network.cloudflare.remove")}</Text>
                </Button>
              )}
            </>
          )}
        </>
      )}
      {mode === "custom" && (
        <>
          {servers.map((row, index) => (
            <View key={index} className="gap-2 rounded-lg border border-border p-3">
              <Text>{t("mirror_network.custom.server_index", { index: index + 1 })}</Text>
              <AutosizeTextArea
                value={row.urls}
                onChangeText={(urls) => change(index, { urls })}
                editable={!disabled}
                autoCapitalize="none"
                autoCorrect={false}
                placeholder={t("mirror_network.custom.urls")}
              />
              <TextField
                value={row.username}
                onChangeText={(username) => change(index, { username })}
                editable={!disabled}
                autoCorrect={false}
                autoCapitalize="none"
                placeholder={t("mirror_network.custom.username")}
              />
              {!locked && (
                <>
                  <TextField
                    value={row.password}
                    onChangeText={(password) => change(index, { password })}
                    editable={!disabled}
                    autoCorrect={false}
                    autoCapitalize="none"
                    secureTextEntry
                    placeholder={t(
                      row.hasCredential
                        ? "mirror_network.custom.credential_saved"
                        : "mirror_network.custom.credential",
                    )}
                  />
                  <Button
                    variant="ghost"
                    disabled={disabled}
                    onPress={() => setServers((prev) => prev.filter((_, i) => index !== i))}
                  >
                    <Text>{t("mirror_network.custom.remove")}</Text>
                  </Button>
                </>
              )}
            </View>
          ))}
          {!locked && (
            <Button
              variant="outline"
              disabled={disabled}
              onPress={() =>
                setServers([...servers, { urls: "", username: "", password: "", hasCredential: false }])
              }
            >
              <Text>{t("mirror_network.custom.add")}</Text>
            </Button>
          )}
        </>
      )}
      <Text accessibilityRole="header" className="font-semibold">
        {t("mirror_network.transport_policy_label")}
      </Text>
      {(["all", "relay"] as const).map((value) => (
        <Button
          key={value}
          variant={value === policy ? "default" : "outline"}
          disabled={disabled}
          onPress={() => setPolicy(value)}
        >
          <Text>{t(`mirror_network.transport_policy_${value}`)}</Text>
        </Button>
      ))}
      <View className="min-h-12 flex-row items-center justify-between gap-3">
        <Text className="flex-1">{t("mirror_network.notify")}</Text>
        <Switch
          accessibilityLabel={t("mirror_network.notify")}
          checked={notify}
          disabled={disabled}
          onCheckedChange={setNotify}
        />
      </View>
      {!locked && (
        <Button disabled={disabled || !dirty} onPress={() => save()}>
          <Text>{t("mirror_network.save")}</Text>
        </Button>
      )}
    </>
  );
}

function MirrorLog({ ws, user, admin }: { ws: string; user: string | null; admin: boolean }) {
  const { t } = useT("runtime");
  const locale = useLocale();
  const qc = useQueryClient();
  const key = ["mirror-events", ws, user];
  const query = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => api.mirrorEvents(ws, signal),
    retry: false,
  });
  const clear = useMutation({
    mutationFn: () => api.mirrorEvents(ws, undefined, true),
    onSuccess: (value) => qc.setQueryData(key, value),
    onError: () => Alert.alert(t("mirror_network.log.clear_failed")),
  });
  return (
    <>
      {admin && (
        <Button
          variant="outline"
          disabled={!query.data?.events.length || clear.isPending}
          onPress={() =>
            Alert.alert(
              t("mirror_network.log.clear_confirm_title"),
              t("mirror_network.log.clear_confirm_description"),
              [
                { text: t("mirror_network.log.clear_cancel"), style: "cancel" },
                {
                  text: t("mirror_network.log.clear_confirm_action"),
                  style: "destructive",
                  onPress: () => clear.mutate(),
                },
              ],
            )
          }
        >
          <Text>{t("mirror_network.log.clear")}</Text>
        </Button>
      )}
      {query.isError ? (
        <Button onPress={() => void query.refetch()}>
          <Text>{t("collaboration:retry")}</Text>
        </Button>
      ) : !query.data?.events.length ? (
        <Text>{t(query.isLoading ? "collaboration:loading" : "mirror_network.log.empty")}</Text>
      ) : (
        query.data.events.map((event) => (
          <View key={event.id} className="gap-1 border-b border-border py-3">
            <Text>{event.runtime_name || t("mirror_network.log.unknown_runtime")}</Text>
            <Text className="text-sm text-muted-foreground">
              {t(`mirror_network.log.events.${event.event}`, { defaultValue: event.event })} ·{" "}
              {new Date(event.created_at).toLocaleString(locale)}
            </Text>
            {!!event.failure_reason && (
              <Text className="text-sm text-destructive">{event.failure_reason}</Text>
            )}
          </View>
        ))
      )}
    </>
  );
}
