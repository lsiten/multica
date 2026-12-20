import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { router } from "expo-router";
import { useQuery } from "@tanstack/react-query";
import type { JevDecisionLogFilters, JevDecisionLogSummary } from "@multica/core/types/jev-decision-logs";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { TextField } from "@/components/ui/text-field";
import { api } from "@/data/api";
import { useWorkspaceAccess } from "@/data/queries/workspace-access";
import { useLocale, useT } from "@/lib/i18n";

export default function JevDecisions() {
  const { t } = useT("runtime");
  const { ws, userId, admin, slug, loading } = useWorkspaceAccess();
  const locale = useLocale();
  const [draft, setDraft] = useState<JevDecisionLogFilters>({});
  const [filters, setFilters] = useState<JevDecisionLogFilters>({});
  const [invalid, setInvalid] = useState(false);
  const logs = useQuery({
    queryKey: ["jev-decisions", ws, userId, filters],
    queryFn: ({ signal }) => api.jevDecisions(ws, filters, signal),
    enabled: admin,
    retry: false,
    gcTime: 0,
  });
  if (!admin) return <Text className="p-4">{t(loading ? "jev.loading" : "jev.admin_only")}</Text>;
  const apply = () => {
    const from = draft.from ? new Date(draft.from) : undefined;
    const to = draft.to ? new Date(draft.to) : undefined;
    if (
      (from && !Number.isFinite(from.getTime())) ||
      (to && !Number.isFinite(to.getTime())) ||
      (from && to && from > to)
    ) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    setFilters({ ...draft, from: from?.toISOString(), to: to?.toISOString(), limit: 20, offset: 0 });
  };
  const page = logs.data;
  const move = (offset: number) => setFilters({ ...filters, offset, as_of: page?.as_of });
  const source = (log: JevDecisionLogSummary): string =>
    log.source === "agent_context"
      ? t(log.evaluation_mode === "self_assessment" ? "jev_logs.self_assessment" : "jev_logs.historical")
      : t(
          log.source === "system_one"
            ? "jev_logs.native_protocol"
            : log.source === "unknown"
              ? "jev_logs.unknown"
              : `jev.${log.source}`,
        );
  return (
    <ScrollView
      className="flex-1 bg-background"
      contentContainerClassName="gap-3 p-4 pb-10"
      keyboardShouldPersistTaps="handled"
    >
      {(["q", "agent", "from", "to"] as const).map((key) => (
        <TextField
          key={key}
          autoCorrect={false}
          autoCapitalize="none"
          value={draft[key] ?? ""}
          placeholder={t(
            key === "q"
              ? "jev_logs.search_placeholder"
              : key === "agent"
                ? "jev_logs.agent_placeholder"
                : `jev_logs.${key}`,
          )}
          onChangeText={(value) => setDraft({ ...draft, [key]: value })}
        />
      ))}
      <View className="flex-row flex-wrap gap-2">
        {["", "agent_context", "remote", "local", "system_one"].map((item) => (
          <Button
            key={item}
            variant={(draft.source ?? "") === item ? "default" : "outline"}
            size="sm"
            onPress={() => setDraft({ ...draft, source: item })}
          >
            <Text>
              {t(
                !item
                  ? "jev_logs.all_sources"
                  : item === "system_one"
                    ? "jev_logs.native_protocol"
                    : `jev.${item}`,
              )}
            </Text>
          </Button>
        ))}
      </View>
      <View className="flex-row flex-wrap gap-2">
        {["", "running", "success", "error", "rejected"].map((item) => (
          <Button
            key={item}
            variant={(draft.result_class ?? "") === item ? "default" : "outline"}
            size="sm"
            onPress={() => setDraft({ ...draft, result_class: item })}
          >
            <Text>{t(`jev_logs.${item || "all_results"}`)}</Text>
          </Button>
        ))}
      </View>
      {invalid && <Text className="text-sm text-destructive">{t("jev_logs.time_invalid")}</Text>}
      <View className="flex-row flex-wrap gap-2">
        <Button onPress={apply}>
          <Text>{t("jev_logs.apply")}</Text>
        </Button>
        <Button
          variant="outline"
          onPress={() => {
            setDraft({});
            setFilters({});
            setInvalid(false);
          }}
        >
          <Text>{t("jev_logs.clear")}</Text>
        </Button>
        <Button
          variant="ghost"
          onPress={() => {
            if (filters.as_of) setFilters({ ...filters, offset: 0, as_of: undefined });
            else void logs.refetch();
          }}
        >
          <Text>{t("jev_logs.refresh")}</Text>
        </Button>
      </View>
      {logs.isError ? (
        <Button variant="outline" onPress={() => void logs.refetch()}>
          <Text>{t("jev.retry")}</Text>
        </Button>
      ) : !page ? (
        <Text>{t("jev_logs.loading")}</Text>
      ) : (
        <>
          <Text className="text-sm text-muted-foreground">{t("jev_logs.total", { count: page.total })}</Text>
          {!page.items.length && <Text>{t("jev_logs.empty")}</Text>}
          {page.items.map((item) => (
            <Pressable
              key={item.id}
              className="gap-1 border-t border-border py-3 active:bg-secondary"
              accessibilityRole="button"
              onPress={() =>
                slug &&
                router.push({
                  pathname: "/[workspace]/more/settings/decision/[id]",
                  params: { workspace: slug, id: item.id },
                })
              }
            >
              <Text className="font-semibold">
                {item.agent_name} · {item.issue_identifier || item.task_id}
              </Text>
              <Text className="text-sm">
                {source(item)} · {t(`jev_logs.${item.result_class}`)}
              </Text>
              <Text className="text-xs text-muted-foreground">
                {new Date(item.started_at).toLocaleString(locale)} ·{" "}
                {t("jev_logs.milliseconds", { value: item.duration_ms })}
              </Text>
            </Pressable>
          ))}
          <View className="flex-row items-center justify-between gap-2">
            <Button
              variant="outline"
              disabled={!page.offset}
              onPress={() => move(Math.max(0, page.offset - page.limit))}
            >
              <Text>{t("jev_logs.previous")}</Text>
            </Button>
            <Text>
              {t("jev_logs.page", {
                page: Math.floor(page.offset / page.limit) + 1,
                pages: Math.max(1, Math.ceil(page.total / page.limit)),
              })}
            </Text>
            <Button
              variant="outline"
              disabled={page.offset + page.limit >= page.total}
              onPress={() => move(page.offset + page.limit)}
            >
              <Text>{t("jev_logs.next")}</Text>
            </Button>
          </View>
        </>
      )}
    </ScrollView>
  );
}
