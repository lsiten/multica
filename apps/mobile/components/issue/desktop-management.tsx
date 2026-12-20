import { useEffect, useRef, useState } from "react";
import { Alert, View } from "react-native";
import { useQuery } from "@tanstack/react-query";
import { desktopManagementTarget, type ControlView } from "@multica/core/runtimes/desktop-control";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { api } from "@/data/api";
import { useAuthStore } from "@/data/auth-store";
import { memberListOptions } from "@/data/queries/members";
import { useWorkspaceStore } from "@/data/workspace-store";
import { useT } from "@/lib/i18n";

type Transport = ReturnType<typeof api.taskDesktopControl>;

export function useDesktopManagement(
  transport: Transport,
  accountId: string,
  workspaceId: string,
  runtimeId: string,
  sessionId: string,
  state: ControlView["state"],
) {
  const { t } = useT("common");
  const observer = ["view", "ended", "unknown", "busy", "approval_pending", "other_controller"].includes(
    state,
  );
  const status = useQuery({
    queryKey: ["task-desktop-control", workspaceId, accountId, runtimeId, sessionId],
    queryFn: ({ signal }) => transport.status(signal),
    enabled: observer,
    retry: false,
    gcTime: 0,
    refetchInterval: (query) => (query.state.data?.state === "approval_pending" ? 2000 : 5000),
  });
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [now, setNow] = useState(Date.now);
  const current = observer && status.isSuccess ? status.data : null;
  const target = desktopManagementTarget(current, Math.max(status.dataUpdatedAt, now));
  const expires = target?.expires;
  useEffect(() => {
    if (!expires) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.max(1, expires - Date.now()));
    return () => clearTimeout(timer);
  }, [expires]);
  const members = useQuery({ ...memberListOptions(workspaceId), enabled: !!target });
  const identity = JSON.stringify([workspaceId, accountId, runtimeId, sessionId]);
  const valid = useRef("");
  useEffect(() => {
    valid.current = identity;
    return () => {
      valid.current = "";
    };
  }, [identity]);
  const act = async (action: "approve" | "deny" | "takeBack") => {
    if (!target || inFlight.current || valid.current !== identity) return;
    const live = () =>
      valid.current === identity &&
      useAuthStore.getState().user?.id === accountId &&
      useWorkspaceStore.getState().currentWorkspaceId === workspaceId;
    if (!live()) return;
    inFlight.current = true;
    setBusy(true);
    try {
      const refreshed = await status.refetch({ throwOnError: true });
      const latest = desktopManagementTarget(refreshed.data);
      if (
        !live() ||
        !latest ||
        latest.id !== target.id ||
        latest.kind !== target.kind ||
        latest.member !== target.member
      ) {
        if (live()) Alert.alert(t("desktop_control.changed"));
        return;
      }
      if (action === "approve" && latest.kind === "approval")
        await transport.approve(latest.id, latest.member);
      if (action === "deny" && latest.kind === "approval") await transport.deny(latest.id);
      if (action === "takeBack" && latest.kind === "lease") await transport.takeBack(latest.id);
    } catch {
      if (live()) Alert.alert(t("desktop_control.unknown"));
    } finally {
      inFlight.current = false;
      if (live()) {
        setBusy(false);
        void status.refetch();
      }
    }
  };
  const name = members.data?.find((item) => item.user_id === target?.member)?.name || target?.member;
  const actions = target && (
    <View className="flex-row flex-wrap items-center gap-2 bg-secondary px-3 py-2">
      <Text className="min-w-24 flex-1 text-sm" numberOfLines={2}>
        {t(
          target.kind === "approval"
            ? "desktop_control.approval_pending"
            : "desktop_control.other_controller",
        )}{" "}
        · {name}
      </Text>
      {target.kind === "approval" ? (
        <>
          <Button size="sm" variant="outline" disabled={busy} onPress={() => void act("deny")}>
            <Text>{t("desktop_control.deny_control")}</Text>
          </Button>
          <Button
            size="sm"
            disabled={busy}
            onPress={() =>
              Alert.alert(t("desktop_control.approve_control"), name, [
                { text: t("actions.cancel"), style: "cancel" },
                { text: t("desktop_control.approve_control"), onPress: () => void act("approve") },
              ])
            }
          >
            <Text>{t("desktop_control.approve_control")}</Text>
          </Button>
        </>
      ) : (
        <Button
          size="sm"
          variant="destructive"
          disabled={busy}
          onPress={() =>
            Alert.alert(
              t("desktop_control.take_back_control"),
              t("desktop_control.take_back_control_hint"),
              [
                { text: t("actions.cancel"), style: "cancel" },
                {
                  text: t("desktop_control.take_back_control"),
                  style: "destructive",
                  onPress: () => void act("takeBack"),
                },
              ],
            )
          }
        >
          <Text>{t("desktop_control.take_back_control")}</Text>
        </Button>
      )}
    </View>
  );
  const other = current?.state === "approval_pending" || current?.state === "other_controller";
  const label = other
    ? current.state
    : (state === "approval_pending" || state === "other_controller") && current?.state === "view_only"
      ? "view"
      : state;
  return { actions, label, unavailable: busy || other };
}
