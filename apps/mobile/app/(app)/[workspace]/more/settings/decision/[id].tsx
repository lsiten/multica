import { ScrollView, View } from "react-native";
import { useLocalSearchParams } from "expo-router";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { api } from "@/data/api";
import { useWorkspaceAccess } from "@/data/queries/workspace-access";
import { useT } from "@/lib/i18n";

export default function DecisionDetail() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { t } = useT("runtime");
  const { ws, userId, admin, loading } = useWorkspaceAccess();
  const query = useQuery({
    queryKey: ["jev-decision", ws, userId, id],
    queryFn: ({ signal }) => api.jevDecision(ws, id, signal),
    enabled: !!id && admin,
    retry: false,
    gcTime: 0,
  });
  if (!admin) return <Text className="p-4">{t(loading ? "jev.loading" : "jev.admin_only")}</Text>;
  const log = query.data;
  if (!log || query.isError)
    return (
      <View className="flex-1 gap-4 bg-background p-4">
        <Text>{t(query.isPending ? "jev_logs.loading" : "jev_logs.load_failed")}</Text>
        {query.isError && (
          <Button onPress={() => void query.refetch()}>
            <Text>{t("jev.retry")}</Text>
          </Button>
        )}
      </View>
    );
  return (
    <ScrollView className="flex-1 bg-background" contentContainerClassName="gap-3 p-4 pb-12">
      <Text className="font-semibold">
        {log.agent_name} · {t(`jev_logs.${log.result_class}`)}
      </Text>
      {log.source === "agent_context" && (
        <Text>
          {t(log.evaluation_mode === "self_assessment" ? "jev_logs.self_assessment" : "jev_logs.historical")}
        </Text>
      )}
      <Text selectable className="text-xs text-muted-foreground">
        {log.tool} · {log.model} · {log.task_id}
      </Text>
      {!!log.error_code && (
        <Text selectable className="text-sm text-destructive">
          {log.error_code}
        </Text>
      )}
      {(["input", "output"] as const).map((key) => (
        <View key={key} className="gap-2">
          <Text accessibilityRole="header" className="font-semibold">
            {t(`jev_logs.${key}`)}
          </Text>
          <Text selectable className="font-mono text-xs">
            {log[key]}
          </Text>
        </View>
      ))}
      <Text accessibilityRole="header" className="font-semibold">
        {t("jev_logs.requests")}
      </Text>
      {!log.requests.length && (
        <Text className="text-sm text-muted-foreground">{t("jev_logs.no_requests")}</Text>
      )}
      {log.requests.map((attempt) => (
        <View key={attempt.attempt} className="gap-2 border-t border-border py-3">
          <Text>
            {t("jev_logs.attempt", { value: attempt.attempt })} · {attempt.variant} · {attempt.http_status}
          </Text>
          <Text selectable className="font-mono text-xs">
            {attempt.input}
          </Text>
          <Text selectable className="font-mono text-xs">
            {attempt.output}
          </Text>
          {attempt.response_incomplete && (
            <Text className="text-sm text-warning">{t("jev_logs.response_incomplete")}</Text>
          )}
        </View>
      ))}
    </ScrollView>
  );
}
