import { useState } from "react";
import { Alert, Pressable, ScrollView, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { useMutation, useQuery } from "@tanstack/react-query";
import { z } from "zod";
import { isRuntimeUsableForUser } from "@multica/core/runtimes/access";
import { runtimeDisplayLabel } from "@multica/core/runtimes/display";
import { randomUUID } from "expo-crypto";
import type { ApplicationOperationRequest } from "@multica/core/applications/schema";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { Switch } from "@/components/ui/switch";
import { ApplicationActivity } from "@/components/applications/application-activity";
import { useSubmitApplication, useApplicationBoard } from "@/data/queries/applications";
import { runtimeListOptions } from "@/data/queries/runtimes";
import { api } from "@/data/api";
import { useT } from "@/lib/i18n";

const actions = z.enum(["start", "stop", "restart", "publish", "unpublish", "delete"]);

export default function OperationSheet() {
  const params = useLocalSearchParams<{
    id: string;
    action: string;
    runtimeId?: string;
    revision: string;
  }>();
  const action = actions.safeParse(params.action).data;
  const { ws, user, board, refresh, stale, denied } = useApplicationBoard();
  const application = board.data?.applications.find((a) => a.id === params.id);
  const revision = Number(params.revision);
  const { t } = useT("applications");
  const [runtimeId, setRuntimeId] = useState(params.runtimeId ?? "");
  const [force, setForce] = useState(false);
  const [placements, setPlacements] = useState<Record<string, string>>({});
  const runtimes = useQuery({ ...runtimeListOptions(ws), refetchOnMount: "always" });
  const capable = (runtimes.data ?? []).filter(
    (r) =>
      r.workspace_id === ws &&
      Array.isArray(r.metadata.capabilities) &&
      r.metadata.capabilities.includes("applications-v1") &&
      !!user &&
      isRuntimeUsableForUser(r, user),
  );
  const requiresPlan = action && !["stop", "unpublish", "delete"].includes(action);
  const plan = useQuery({
    queryKey: ["applications", ws, "plan", params.id, revision],
    queryFn: ({ signal }) => api.applicationPlan(ws, params.id, signal),
    enabled: !!ws && !!params.id && !!requiresPlan,
  });
  const submitOperation = useSubmitApplication(ws);
  const send = useMutation({
    mutationFn: (request: ApplicationOperationRequest) => submitOperation(params.id, request),
    onSettled: () => refresh(),
    onError: () => Alert.alert(t("operation_unconfirmed")),
  });
  if (send.data && send.data.workspace_id === ws && send.data.application_id === params.id && board.data) {
    if (!application || denied.has(send.data.id)) return <Text className="p-4">{t("load_failed")}</Text>;
    const receipt = board.data.operations.find((row) => row.id === send.data.id) ?? send.data;
    return (
      <ScrollView className="flex-1 bg-background" contentContainerClassName="gap-3 p-4">
        <ApplicationActivity stale={stale} ws={ws} board={{ ...board.data, operations: [receipt] }} />
        <Button variant="outline" onPress={() => router.back()}>
          <Text>{t("collaboration:done")}</Text>
        </Button>
      </ScrollView>
    );
  }
  if (!application || !action || application.revision !== revision)
    return <Text className="p-4">{t(board.isPending ? "collaboration:loading" : "revision_missing")}</Text>;
  const placementIds = new Set(
    plan.data?.nodes.flatMap((node) => [node.id, ...node.dependencies.map((d) => d.id)]),
  );
  placementIds.delete(application.id);
  const usable = (id: string) => capable.some((r) => r.id === id && r.status === "online");
  const awaiting = board.data?.operations.some((op) => op.application_id === params.id &&
    op.action === action && op.snapshot.root_runtime_id === runtimeId && !op.completed_at &&
    (stale.has(op.id) || ["queued", "running", "cancelling"].includes(op.state)));
  const canSend =
    !awaiting && !runtimes.isError &&
    !runtimes.isFetching &&
    usable(runtimeId) &&
    (!requiresPlan || (!!plan.data && !plan.isError && !plan.isFetching)) &&
    Object.entries(placements).every(([id, placement]) => placementIds.has(id) && usable(placement));
  const submit = () => {
    if (!canSend || send.isPending) return;
    const request = { action, revision, runtime_id: runtimeId, placements, force };
    send.mutate({ ...request, idempotency_key: randomUUID() });
  };
  const picker = (current: string, select: (id: string) => void) =>
    capable.map((host) => (
      <Pressable
        key={host.id}
        accessibilityRole="radio"
        accessibilityState={{ checked: current === host.id, disabled: host.status !== "online" }}
        disabled={host.status !== "online" || send.isPending}
        onPress={() => select(host.id)}
        className="min-h-12 justify-center border-b border-border py-2 active:bg-secondary"
      >
        <Text className={host.id === current ? "font-semibold text-brand" : ""}>
          {runtimeDisplayLabel(host)}
        </Text>
        <Text className="text-xs text-muted-foreground">{t(`status.${host.status}`)}</Text>
      </Pressable>
    ));
  return (
    <ScrollView
      className="flex-1 bg-background"
      contentContainerClassName="gap-3 px-4 pt-5 pb-8"
      keyboardShouldPersistTaps="handled"
      automaticallyAdjustKeyboardInsets
    >
      <Text accessibilityRole="header" className="text-lg font-semibold">
        {t(action === "delete" ? "delete_instance" : action)} · {application.name}
      </Text>
      <View className="gap-2">
        <Text className="text-sm text-muted-foreground">
          {t("revision")} {revision}
        </Text>
        {action === "delete" && <Text className="text-destructive">{t("delete_instance_help")}</Text>}
        {params.runtimeId ? (
          <Text className="font-semibold">
            {capable
              .filter((host) => host.id === runtimeId)
              .map(runtimeDisplayLabel)
              .join("") || t("private_runtime")}
          </Text>
        ) : (
          <>
            <Text className="font-semibold">{t("select_runtime")}</Text>
            {picker(runtimeId, setRuntimeId)}
          </>
        )}
        {runtimes.isLoading && <Text>{t("collaboration:loading")}</Text>}
        {!runtimes.isLoading && !capable.length && <Text>{t("runtime_upgrade")}</Text>}
        {(plan.isError ||
          runtimes.isError ||
          (!runtimes.isFetching && !capable.some((host) => host.status === "online"))) && (
          <Button
            variant="outline"
            onPress={() => {
              void runtimes.refetch();
              if (requiresPlan) void plan.refetch();
            }}
          >
            <Text>{t("retry")}</Text>
          </Button>
        )}
        {plan.data?.waves.map((wave, i) => (
          <Text key={i} className="text-sm">
            {t("wave", { number: i + 1 })} ·{" "}
            {wave.map((id) => board.data?.applications.find((a) => a.id === id)?.name ?? id).join(", ")}
          </Text>
        ))}
        {application.kind === "composition" &&
          Array.from(placementIds).map((id) => (
            <View key={id} className="mt-3">
              <Text className="font-semibold">
                {t("placement")} · {board.data?.applications.find((a) => a.id === id)?.name}
              </Text>
              {picker(placements[id] ?? runtimeId, (next) =>
                setPlacements((prev) => ({ ...prev, [id]: next })),
              )}
            </View>
          ))}
        {(action === "stop" || action === "restart") && (
          <View className="mt-3 gap-1">
            <View className="min-h-11 flex-row items-center justify-between gap-4">
              <Text className="flex-1">{t("force")}</Text>
              <Switch
                checked={force}
                onCheckedChange={setForce}
                disabled={send.isPending}
                accessibilityLabel={t("force")}
              />
            </View>
            <Text className="text-sm text-muted-foreground">{t("force_help")}</Text>
          </View>
        )}
      </View>
      {awaiting && <Text accessibilityRole="alert">{t("already_running")}</Text>}
      <Button
        disabled={!canSend || send.isPending}
        variant={action === "delete" ? "destructive" : "default"}
        onPress={submit}
      >
        <Text>{t(action === "delete" ? "delete_instance" : action)}</Text>
      </Button>
    </ScrollView>
  );
}
