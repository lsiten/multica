import { useState } from "react";
import { Alert, View } from "react-native";
import { useIsFocused } from "expo-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import * as Clipboard from "expo-clipboard";
import type { ApplicationInstance, ApplicationLog } from "@multica/core/applications/schema";
import { Text } from "@/components/ui/text";
import { TextField } from "@/components/ui/text-field";
import { Button } from "@/components/ui/button";
import { api } from "@/data/api";
import { useT } from "@/lib/i18n";

type Stream = ApplicationLog & { truncated: boolean; added: boolean };
export function ApplicationLogs({ instance }: { instance: ApplicationInstance }) {
  const { t } = useT("applications");
  const [search, setSearch] = useState("");
  const [paused, setPaused] = useState(false);
  const focused = useIsFocused();
  const client = useQueryClient();
  const key = ["application-logs", instance.workspace_id, instance.application_id, instance.id] as const;
  const logs = useQuery({
    queryKey: key,
    enabled: focused && !paused,
    retry: false,
    gcTime: 0,
    queryFn: async ({ signal }): Promise<Stream> => {
      const previous = client.getQueryData<Stream>(key);
      const page = await api.applicationLogs(
        instance.workspace_id,
        instance.application_id,
        instance.id,
        previous?.cursor ?? "",
        signal,
      );
      const text = (page.gap ? "" : (previous?.text ?? "")) + page.text;
      const limit = 256 * 1024;
      return {
        ...page,
        text: text.slice(-limit),
        added: !!page.text,
        gap: !!previous?.gap || page.gap,
        truncated: text.length > limit || (!!previous?.truncated && !page.gap),
      };
    },
    refetchInterval: (q) => (q.state.status === "error" ? false : q.state.data?.added ? 300 : 3000),
  });
  const text = logs.data?.text ?? "";
  const matches = !search.trim()
    ? text
    : text
        .split("\n")
        .filter((line) => line.toLowerCase().includes(search.trim().toLowerCase()))
        .join("\n");
  return (
    <View className="gap-3">
      <TextField
        placeholder={t("search_logs")}
        accessibilityLabel={t("search_logs")}
        value={search}
        onChangeText={setSearch}
      />
      <View className="flex-row flex-wrap gap-2">
        <Button variant="outline" onPress={() => setPaused(!paused)}>
          <Text>{t(paused ? "resume_logs" : "pause_logs")}</Text>
        </Button>
        <Button
          variant="outline"
          disabled={!matches}
          onPress={() => void Clipboard.setStringAsync(matches).catch(() => Alert.alert(t("load_failed")))}
        >
          <Text>{t("copy_logs")}</Text>
        </Button>
      </View>
      {logs.isError && (
        <Button variant="outline" onPress={() => void logs.refetch()}>
          <Text>{t("retry")}</Text>
        </Button>
      )}
      {logs.data?.gap && <Text className="text-sm text-warning">{t("log_gap")}</Text>}
      {logs.data?.truncated && <Text className="text-sm text-warning">{t("log_truncated")}</Text>}
      <Text selectable className="font-mono text-xs">
        {matches || t(logs.isPending ? "collaboration:loading" : "collaboration:empty")}
      </Text>
    </View>
  );
}
