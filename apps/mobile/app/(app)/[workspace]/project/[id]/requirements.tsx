import { useMemo, useState } from "react";
import { FlatList, Pressable, ScrollView, View } from "react-native";
import { useQuery } from "@tanstack/react-query";
import { router, useLocalSearchParams } from "expo-router";
import {
  matchesRequirement,
  projectRequirementRows,
  requirementFilters,
  type RequirementFilter,
} from "@multica/core/projects/requirement-list";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { TextField } from "@/components/ui/text-field";
import { deliveryOptions } from "@/data/queries/delivery";
import { projectDetailOptions } from "@/data/queries/projects";
import { useWorkspaceAccess } from "@/data/queries/workspace-access";
import { useActorLookup } from "@/data/use-actor-name";
import { useT } from "@/lib/i18n";

export default function Requirements() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { ws, slug, member, userId, loading } = useWorkspaceAccess();
  const { t } = useT("projects");
  const { getName } = useActorLookup();
  const project = useQuery(projectDetailOptions(ws, id));
  const query = useQuery({ ...deliveryOptions(ws, id), enabled: !!ws && !!id && member });
  const [filter, setFilter] = useState<RequirementFilter>("all");
  const [term, setTerm] = useState("");
  const rows = useMemo(() => query.data ? projectRequirementRows(query.data, userId) : [], [query.data, userId]);

  if (loading || !slug) return <Text className="p-4">{t("delivery.loading")}</Text>;
  if (!member || query.isError || project.isError) return (
    <View className="gap-3 p-4">
      <Text>{t("delivery.load_failed")}</Text>
      {member && <Button variant="outline" onPress={() => {
        void query.refetch();
        void project.refetch();
      }}><Text>{t("delivery.retry")}</Text></Button>}
    </View>
  );
  if (!query.data || !project.data) return <Text className="p-4">{t("delivery.loading")}</Text>;
  const labels: Record<RequirementFilter, string> = {
    all: t("work_progress.filters.all"),
    mine: t("delivery.mine"),
    review: t("work_progress.reasons.requirement_review"),
    breakdown: t("issues:requirement.awaiting_breakdown"),
    delivery: t("issues:status.in_progress"),
    acceptance: t("issues:requirement.awaiting_acceptance"),
    accepted: t("issues:requirement.accepted"),
    required: t("delivery.required"),
    unplanned: t("delivery.unplanned"),
  };
  const phases: Record<string, string> = {
    ...labels,
    review: t("issues:requirement.pending_confirm"),
    change_review: t("issues:requirement.change_pending"),
    scope_moved: t("delivery.scope_moved"),
    no_delivery: t("delivery.no_delivery"),
    cancelled: t("issues:status.cancelled"),
  };
  const search = term.trim().toLowerCase();
  const results = rows.filter(row => matchesRequirement(row, filter) &&
    (!search || [row.requirement.identifier, row.requirement.title, row.batch?.title]
      .some(value => value?.toLowerCase().includes(search))));
  return (
    <View className="flex-1 gap-3 bg-background pt-3">
      <View className="gap-3 px-4">
        {!project.data.archived_at && <Button onPress={() => router.push({
          pathname: "/[workspace]/new-issue", params: { workspace: slug, projectId: id, kind: "requirement" },
        })}><Text>{t("delivery.create_requirement")}</Text></Button>}
        <TextField value={term} onChangeText={setTerm} placeholder={t("delivery.search")} accessibilityLabel={t("delivery.search")} />
      </View>
      <View>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerClassName="gap-2 px-4">
          {requirementFilters.map(key => (
            <Button key={key} size="sm" variant={filter === key ? "default" : "outline"}
              accessibilityState={{ selected: filter === key }} onPress={() => setFilter(key)}>
              <Text>{labels[key]} {rows.filter(row => matchesRequirement(row, key)).length}</Text>
            </Button>
          ))}
        </ScrollView>
      </View>
      <FlatList
        key={filter}
        data={results}
        keyExtractor={row => row.requirement.id}
        refreshing={query.isRefetching}
        onRefresh={() => void query.refetch()}
        contentContainerClassName="px-4 pb-12"
        ListEmptyComponent={<Text className="py-6 text-muted-foreground">
          {t(rows.length ? "delivery.no_matches" : "delivery.no_requirements")}
        </Text>}
        renderItem={({ item: { requirement: item, batch, blocked, required } }) => (
          <Pressable accessibilityRole="button" className="gap-1 border-b border-border py-3" onPress={() => router.push({
            pathname: "/[workspace]/issue/[id]",
            params: { workspace: slug, id: item.id, ...(item.review_id ? { highlight: item.review_id } : {}) },
          })}>
            <Text className="font-medium">{item.identifier} · {item.title}</Text>
            <Text className="text-sm">{[phases[item.phase] ?? t("delivery.unavailable"),
              required && t("delivery.required"), blocked && t("delivery.dependency"),
              item.has_draft && !item.review_id && t("issues:requirement.change_draft")].filter(Boolean).join(" · ")}</Text>
            <Text className="text-sm text-muted-foreground">{[
              item.assignee_type === "" ? t("work_progress.no_assignee")
                : item.assignee_id && item.assignee_type && getName(item.assignee_type, item.assignee_id),
              batch?.title, item.due_date ?? batch?.due_date,
            ].filter(Boolean).join(" · ")}</Text>
            {item.review_id && <Text className="text-sm font-medium">
              {item.reviewer_id && item.reviewer_id !== userId
                ? t("delivery.review_assignment", { name: getName("member", item.reviewer_id) })
                : t("issues:requirement.open_review")}
            </Text>}
          </Pressable>
        )}
      />
    </View>
  );
}
