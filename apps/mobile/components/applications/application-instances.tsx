import { useLayoutEffect, useRef, useState } from "react";
import { Alert, Pressable, View } from "react-native";
import { router } from "expo-router";
import { randomUUID } from "expo-crypto";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  currentBulkSelection,
  enqueueBulk,
  type ApplicationBulkOperationItem,
  type BulkAction,
} from "@multica/core/applications/bulk";
import type { ApplicationBoard, ApplicationInstance } from "@multica/core/applications/schema";
import type { ApplicationRequestKey } from "@multica/core/applications/request-key";
import { runtimeDisplayLabel } from "@multica/core/runtimes/display";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Text } from "@/components/ui/text";
import { useSubmitApplication } from "@/data/queries/applications";
import { ApplicationActivity } from "./application-activity";
import { runtimeListOptions } from "@/data/queries/runtimes";
import { currentSessionEpoch, sessionEpochChanged } from "@/data/session-epoch";
import { useWorkspaceStore } from "@/data/workspace-store";
import { useT } from "@/lib/i18n";

export function ApplicationInstances({
  ws,
  slug,
  board,
  instances,
  stale,
  refresh,
}: {
  ws: string;
  slug: string | null;
  board: ApplicationBoard;
  instances: ApplicationInstance[];
  stale: ReadonlyMap<string, number>;
  refresh: () => Promise<void>;
}) {
  const { t } = useT("applications");
  const [selected, setSelected] = useState<Record<string, ApplicationBulkOperationItem>>({});
  const [force, setForce] = useState(false);
  const runtimes = useQuery(runtimeListOptions(ws));
  const receipts = useRef(new Map<string, ApplicationRequestKey>());
  const submit = useSubmitApplication(ws);
  const current = currentBulkSelection(board, ws, instances, selected);
  const latest = useRef(current);
  useLayoutEffect(() => {
    latest.current = current;
    return () => {
      latest.current = new Map();
    };
  }, [current]);
  const pending = useRef(false);
  const operation = useMutation({
    mutationFn: (action: BulkAction) =>
      enqueueBulk(
        ws,
        { action, force, items: [...latest.current.values()] },
        receipts.current,
        (id, input) => submit(id, input),
        randomUUID,
      ),
    onSuccess: (result) => {
      const unconfirmed = new Set(result.failed.map((entry) => entry.item));
      setSelected((before) =>
        Object.fromEntries(Object.entries(before).filter(([, item]) => unconfirmed.has(item))),
      );
      if (!result.failed.length) setForce(false);
    },
    onSettled: async () => {
      try {
        await refresh();
      } finally {
        pending.current = false;
      }
    },
  });
  const confirm = (action: BulkAction) => {
    const epoch = currentSessionEpoch();
    const title = t("bulk_confirm_title", { action: t(action), count: current.size });
    const names = [...current.values()].map((item) => {
      const runtime = runtimes.data?.find((host) => host.id === item.runtimeId);
      return (
        (board.applications.find((app) => app.id === item.applicationId)?.name ?? item.applicationId) +
        " · " +
        (runtime ? runtimeDisplayLabel(runtime) : item.runtimeId)
      );
    });
    Alert.alert(
      title,
      [t("bulk_confirm_help"), ...(force && action !== "start" ? [t("force")] : []), ...names].join("\n"),
      [
        { text: t("cancel"), style: "cancel" },
        {
          text: t("bulk_confirm"),
          style: action === "start" ? "default" : "destructive",
          onPress: () => {
            if (
              pending.current ||
              sessionEpochChanged(epoch) ||
              useWorkspaceStore.getState().currentWorkspaceId !== ws
            )
              return;
            if (
              !current.size ||
              current.size !== latest.current.size ||
              [...current].some(([id, item]) => latest.current.get(id) !== item)
            ) {
              Alert.alert(t("selection_changed"));
              return;
            }
            pending.current = true;
            operation.mutate(action);
          },
        },
      ],
    );
  };
  return (
    <>
      {!instances.length && <Text className="text-muted-foreground">{t("no_matches")}</Text>}
      {operation.data && (
        <Text accessibilityLiveRegion="polite">
          {t("bulk_accepted", {
            succeeded: operation.data.succeeded.length,
            failed: operation.data.failed.length,
          })}
        </Text>
      )}
      {!!operation.data?.succeeded.length && (
        <ApplicationActivity
          ws={ws}
          stale={stale}
          board={{
            ...board,
            operations: board.operations.filter((op) => operation.data.succeeded.includes(op.id)),
          }}
        />
      )}
      {operation.isError && (
        <Text accessibilityRole="alert" className="text-destructive">
          {t("load_failed")}
        </Text>
      )}
      {current.size > 0 && (
        <View className="gap-2 rounded-lg border border-border p-3">
          <Text className="font-semibold">{t("bulk_selected", { count: current.size })}</Text>
          <View className="min-h-12 flex-row items-center gap-3">
            <Text className="flex-1">{t("force")}</Text>
            <Switch
              accessibilityLabel={t("force")}
              disabled={operation.isPending}
              checked={force}
              onCheckedChange={setForce}
            />
          </View>
          <View className="flex-row flex-wrap gap-2">
            {(["start", "restart", "stop"] as const).map((action) => (
              <Button
                key={action}
                size="sm"
                variant="outline"
                disabled={operation.isPending}
                onPress={() => confirm(action)}
              >
                <Text>{t(action)}</Text>
              </Button>
            ))}
            <Button
              variant="ghost"
              size="sm"
              disabled={operation.isPending}
              onPress={() => {
                setSelected({});
                setForce(false);
              }}
            >
              <Text>{t("cancel")}</Text>
            </Button>
          </View>
        </View>
      )}
      {instances.map((instance) => {
        const app = board.applications.find((item) => item.id === instance.application_id);
        if (!app) return null;
        const runtime = runtimes.data?.find((host) => host.id === instance.runtime_id);
        const name = runtime ? runtimeDisplayLabel(runtime) : instance.runtime_id;
        return (
          <View
            key={instance.id}
            className="min-h-14 flex-row items-center gap-3 border-b border-border py-2"
          >
            <Pressable
              accessibilityRole="button"
              className="flex-1 gap-1 py-1 active:opacity-60"
              onPress={() =>
                slug &&
                router.push({
                  pathname: "/[workspace]/more/application/[id]",
                  params: { workspace: slug, id: app.id },
                })
              }
            >
              <Text className="font-medium">{app.name}</Text>
              <Text className="text-sm text-muted-foreground">
                {name} · {t("status." + instance.status)}
              </Text>
            </Pressable>
            {instance.can_manage && (
              <Switch
                checked={current.has(instance.id)}
                disabled={operation.isPending}
                accessibilityLabel={t("select_instance", { name: app.name + " · " + name })}
                onCheckedChange={(checked) => {
                  operation.reset();
                  const next = Object.fromEntries(current);
                  if (checked)
                    next[instance.id] = {
                      applicationId: app.id,
                      runtimeId: instance.runtime_id,
                      revision: app.revision,
                    };
                  else delete next[instance.id];
                  if (!Object.keys(next).length) setForce(false);
                  setSelected(next);
                }}
              />
            )}
          </View>
        );
      })}
    </>
  );
}
