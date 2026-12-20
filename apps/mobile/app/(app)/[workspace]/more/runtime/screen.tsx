import { useState } from "react";
import { Pressable, ScrollView } from "react-native";
import { useIsFocused } from "expo-router";
import { useQuery } from "@tanstack/react-query";
import { runtimeDisplayLabel } from "@multica/core/runtimes/display";
import type { MirrorSourceBinding } from "@multica/core/types/vscreen";
import { TaskDesktopStream } from "@/components/issue/task-desktop-stream";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { api } from "@/data/api";
import { useRuntimeAccess } from "@/data/queries/runtime-access";
import { useT } from "@/lib/i18n";

function bindingKey(row: MirrorSourceBinding) {
  const { workspaceId, runtimeId, uid, displayId, backendIdentity } = row.resource;
  return JSON.stringify([
    backendIdentity,
    workspaceId,
    runtimeId,
    uid,
    displayId,
    row.source.kind,
    row.source.sourceId,
    row.nativeEpoch,
    row.generation,
  ]);
}

export default function RuntimeScreen() {
  const { t } = useT("runtime");
  const { host, userId, id, ws, usable, online, loading, supports } = useRuntimeAccess();
  const focused = useIsFocused();
  const allowed = focused && usable && online && !!userId && supports("screen-mirror-video-v2");
  const [selection, setSelection] = useState<{ owner: string; key: string }>();
  const scope = JSON.stringify([userId, ws, id, host?.daemon_id]);
  const sources = useQuery({
    queryKey: ["mirror-sources", ws, userId, id, host?.daemon_id],
    queryFn: ({ signal }) => api.runtimeMirrorSources(userId!, ws, id, signal),
    enabled: allowed,
    refetchInterval: 15000,
    retry: false,
    gcTime: 0,
  });
  const displays = sources.isSuccess && allowed ? sources.data.sources : [];
  const selected =
    selection?.owner === scope ? displays.find((entry) => bindingKey(entry) === selection.key) : undefined;
  if (!focused) return null;
  return (
    <ScrollView className="flex-1 bg-background" contentContainerClassName="gap-3 p-4 pb-12">
      <Text accessibilityRole="header" className="font-semibold">
        {t("chooseScreen")}
      </Text>
      {loading || sources.isLoading ? (
        <Text>{t("collaboration:loading")}</Text>
      ) : !allowed || !displays.length ? (
        <Text className="text-sm text-muted-foreground">{t("screenUnavailable")}</Text>
      ) : (
        displays.map((entry) => (
          <Pressable
            key={bindingKey(entry)}
            accessibilityRole="radio"
            accessibilityState={{ checked: entry === selected }}
            className="min-h-12 justify-center border-b border-border py-3 active:bg-secondary"
            onPress={() => setSelection({ owner: scope, key: bindingKey(entry) })}
          >
            <Text className={entry === selected ? "font-semibold text-brand" : ""}>
              {entry.name || entry.source.sourceId} · {entry.width} × {entry.height}
            </Text>
          </Pressable>
        ))
      )}
      {selection && !selected && displays.length > 0 && (
        <Text className="text-sm text-warning">{t("screenUnavailable")}</Text>
      )}
      {selected && host && userId && (
        <>
          <TaskDesktopStream
            key={bindingKey(selected)}
            runtimeView
            accountId={userId}
            binding={selected}
            label={selected.name}
            runtimeName={runtimeDisplayLabel(host)}
            disconnect={() => setSelection(undefined)}
          />
          <Button variant="outline" onPress={() => setSelection(undefined)}>
            <Text>{t("stopScreen")}</Text>
          </Button>
        </>
      )}
      {allowed && (
        <Button variant="ghost" onPress={() => void sources.refetch()}>
          <Text>{t("worktrees.refresh")}</Text>
        </Button>
      )}
    </ScrollView>
  );
}
