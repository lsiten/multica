import { useEffect, useState } from "react";
import { Alert, AppState, Linking, View } from "react-native";
import { router, useIsFocused } from "expo-router";
import { useMutation } from "@tanstack/react-query";
import * as Clipboard from "expo-clipboard";
import type {
  Application,
  ApplicationBoard,
  ApplicationEndpoint,
  ApplicationInstance,
  ApplicationOperationRequest,
  ApplicationServiceAccess,
} from "@multica/core/applications/schema";
import { Text } from "@/components/ui/text";
import { Button } from "@/components/ui/button";
import { api } from "@/data/api";
import { currentSessionEpoch, sessionEpochChanged } from "@/data/session-epoch";
import { useWorkspaceStore } from "@/data/workspace-store";
import { useLocale, useT } from "@/lib/i18n";

export function operate(
  slug: string,
  app: Application,
  action: ApplicationOperationRequest["action"],
  runtimeId?: string,
) {
  router.push({
    pathname: "/[workspace]/more/application-operation",
    params: {
      workspace: slug,
      id: app.id,
      action,
      revision: String(app.revision),
      ...(runtimeId ? { runtimeId } : {}),
    },
  });
}

function Endpoint({
  slug,
  app,
  instance,
  endpoint,
}: {
  slug: string;
  app: Application;
  instance: ApplicationInstance;
  endpoint: ApplicationEndpoint;
}) {
  const { t } = useT("applications");
  const locale = useLocale();
  const focused = useIsFocused();
  const [access, setAccess] = useState<(ApplicationServiceAccess & { expires: number }) | null>(null);
  const published = endpoint.state === "published";
  const ws = app.workspace_id;
  useEffect(() => {
    if (!access) return;
    const timer = setTimeout(() => setAccess(null), Math.max(0, access.expires - Date.now()));
    const listener = AppState.addEventListener("change", (status) => {
      if (status === "background") setAccess(null);
    });
    return () => {
      clearTimeout(timer);
      listener.remove();
    };
  }, [access]);
  if (access && (!published || !focused || !endpoint.can_manage)) setAccess(null);
  const request = useMutation({
    gcTime: 0,
    mutationFn: async (action: "open" | "access") => {
      const epoch = currentSessionEpoch();
      const current = () =>
        !sessionEpochChanged(epoch) && useWorkspaceStore.getState().currentWorkspaceId === ws;
      if (action === "open") {
        const url = await api.applicationLaunch(ws, app.id, endpoint.id);
        if (current()) await Linking.openURL(url);
      } else {
        const next = await api.applicationAccess(ws, app.id, endpoint.id);
        if (current()) setAccess({ ...next, expires: Date.now() + next.expires_in_seconds * 1000 });
      }
    },
    onError: () => Alert.alert(t("load_failed")),
  });
  const copy = (value: string) => {
    void Clipboard.setStringAsync(value).catch(() => Alert.alert(t("collaboration:failed")));
  };
  return (
    <View className="gap-2 border-t border-border py-2">
      <Text selectable className="text-sm">
        {t(endpoint.state)} · {endpoint.port}
        {endpoint.entry_path} · {t(`visibility_${endpoint.visibility}`)}
      </Text>
      {published && (
        <Text className="text-sm text-muted-foreground">
          {t("tunnel_state")} · {t(`status.${endpoint.tunnel_state}`)}
        </Text>
      )}
      {published && (
        <View className="flex-row flex-wrap gap-2">
          <Button
            disabled={
              request.isPending || instance.status !== "running" || endpoint.tunnel_state !== "online"
            }
            onPress={() => request.mutate("open")}
          >
            <Text>{t("open")}</Text>
          </Button>
          {endpoint.can_manage && (
            <>
              <Button
                variant="outline"
                disabled={request.isPending}
                onPress={() => operate(slug, app, "unpublish", instance.runtime_id)}
              >
                <Text>{t("unpublish")}</Text>
              </Button>
              <Button
                variant="outline"
                disabled={request.isPending || !!access}
                onPress={() =>
                  Alert.alert(t("service_access"), t("service_access_help"), [
                    { text: t("cancel"), style: "cancel" },
                    { text: t("create_access"), onPress: () => request.mutate("access") },
                  ])
                }
              >
                <Text>{t("create_access")}</Text>
              </Button>
            </>
          )}
        </View>
      )}
      {access && (
        <View className="gap-2">
          <Text className="text-xs text-muted-foreground">
            {t("access_expires")} {new Date(access.expires).toLocaleString(locale)}
          </Text>
          <Text selectable numberOfLines={2}>
            {access.url}
          </Text>
          <Button variant="outline" onPress={() => copy(access.url)}>
            <Text>{t("copy_access_url")}</Text>
          </Button>
          <Button variant="outline" onPress={() => copy(access.token)}>
            <Text>{t("copy_access_token")}</Text>
          </Button>
          <Button variant="ghost" onPress={() => setAccess(null)}>
            <Text>{t("close")}</Text>
          </Button>
        </View>
      )}
    </View>
  );
}

export function InstanceCard({
  slug,
  app,
  board,
  instance,
  runtime,
  logs,
}: {
  slug: string;
  app: Application;
  board: ApplicationBoard;
  instance: ApplicationInstance;
  runtime: string;
  logs: () => void;
}) {
  const { t } = useT("applications");
  const endpoints = board.endpoints.filter(
    (e) => e.instance_id === instance.id && e.application_id === app.id,
  );
  const external = app.config.mode === "external";
  const active = instance.desired_state === "running";
  return (
    <View className="gap-3 rounded-lg border border-border p-3">
      <Text className="font-semibold">
        {app.name} · {runtime}
      </Text>
      <View className="gap-1">
        <Text className="text-sm">
          {t("process_state")} · {t(`status.${instance.process_state}`)}
        </Text>
        <Text className="text-sm">
          {t("health_state")} · {t(`status.${instance.health_state}`)}
        </Text>
        <Text className="text-sm">
          {t("connection_state")} · {t(`status.${instance.runtime_state}`)}
        </Text>
        <Text className="text-xs text-muted-foreground">
          {t("revision")} {instance.observed_revision || instance.revision} {instance.code_version}{" "}
          {instance.dirty ? t("uncommitted") : ""}
        </Text>
        {instance.revision !== app.revision && (
          <Text className="text-sm text-warning">{t("pending_revision")}</Text>
        )}
        {Object.entries(instance.metrics).map(([key, value]) => (
          <Text key={key} className="text-xs text-muted-foreground">
            {key} · {value}
          </Text>
        ))}
        {!!instance.error && (
          <Text selectable className="text-sm text-destructive">
            {instance.error}
          </Text>
        )}
      </View>
      {endpoints.map((endpoint) => (
        <Endpoint key={endpoint.id} slug={slug} app={app} instance={instance} endpoint={endpoint} />
      ))}
      <View className="flex-row flex-wrap gap-2">
        <Button variant="outline" onPress={logs}>
          <Text>{t("logs")}</Text>
        </Button>
        {instance.can_manage && (
          <>
            <Button
              variant="outline"
              onPress={() => operate(slug, app, active ? "stop" : "start", instance.runtime_id)}
            >
              <Text>
                {t(active ? (external ? "stop_monitor" : "stop") : external ? "check_service" : "start")}
              </Text>
            </Button>
            {!external && (
              <Button variant="outline" onPress={() => operate(slug, app, "restart", instance.runtime_id)}>
                <Text>{t("restart")}</Text>
              </Button>
            )}
            {app.config.port > 0 && active && (
              <Button variant="outline" onPress={() => operate(slug, app, "publish", instance.runtime_id)}>
                <Text>{t("publish")}</Text>
              </Button>
            )}
            <Button variant="ghost" onPress={() => operate(slug, app, "delete", instance.runtime_id)}>
              <Text className="text-destructive">{t("delete_instance")}</Text>
            </Button>
          </>
        )}
      </View>
    </View>
  );
}
