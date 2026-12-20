import { useState } from "react";
import { Pressable, RefreshControl, ScrollView, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { useQuery } from "@tanstack/react-query";
import { deliveryReadiness } from "@multica/core/api/project-delivery";
import { isPastDateOnly } from "@multica/core/issues/date";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { WorkflowHandoff } from "@/components/project/workflow-handoff";
import { deliveryOptions } from "@/data/queries/delivery";
import { useWorkspaceAccess } from "@/data/queries/workspace-access";
import { useActorLookup } from "@/data/use-actor-name";
import { useT } from "@/lib/i18n";

export default function Delivery() {
  const { t } = useT("projects");
  const { ws, slug } = useWorkspaceAccess();
  const { id } = useLocalSearchParams<{ id: string }>();
  const { getName } = useActorLookup();
  const query = useQuery(deliveryOptions(ws, id));
  const [batchId, setBatch] = useState("");
  const view = query.data;
  if (query.isError)
    return (
      <View className="gap-3 p-4">
        <Text>{t("delivery.load_failed")}</Text>
        <Button variant="outline" onPress={() => void query.refetch()}>
          <Text>{t("delivery.retry")}</Text>
        </Button>
      </View>
    );
  if (!view || !slug) return <Text className="p-4">{t("delivery.loading")}</Text>;
  const batch = view.batches.find((item) => item.current.id === batchId) ?? view.batches[0];
  const current = batch?.current;
  const refs = new Map(view.requirements.map((item) => [item.id, item]));
  const phases: Record<string, string> = {
    review: t("issues:requirement.pending_confirm"),
    breakdown: t("issues:requirement.awaiting_breakdown"),
    change_review: t("issues:requirement.change_draft"),
    acceptance: t("issues:requirement.awaiting_acceptance"),
    accepted: t("issues:requirement.accepted"),
    dependency: t("delivery.dependency"),
    external_dependency: t("delivery.external_dependency"),
    cancelled: t("issues:status.cancelled"),
    scope_moved: t("delivery.scope_moved"),
    no_delivery: t("delivery.no_delivery"),
    delivery: t("issues:status.in_progress"),
  };
  const open = (mode: "create" | "edit" | "move" | "complete" | "history") =>
    router.push({
      pathname: "/[workspace]/project/[id]/batch",
      params: {
        workspace: slug,
        id,
        mode,
        ...(mode !== "create" && current ? { batch: current.id, revision: String(current.revision) } : {}),
      },
    });
  const readiness = current && deliveryReadiness(current, view.requirements);
  const previous = new Map(batch?.baseline.scope.map((item) => [item.issue_id, item.required]));
  const items = new Map(current?.scope.map((item) => [item.issue_id, item.required]));
  const canEdit = current?.state === "open" && view.can_manage;
  const openIssue = (issue: string) => router.push(`/${slug}/issue/${issue}`);
  return (
    <ScrollView
      className="flex-1 bg-background"
      contentContainerClassName="gap-4 p-4 pb-12"
      refreshControl={
        <RefreshControl refreshing={query.isRefetching} onRefresh={() => void query.refetch()} />
      }
    >
      {view.can_manage && (
        <Button onPress={() => open("create")}>
          <Text>{t("delivery.create")}</Text>
        </Button>
      )}
      {!current && <Text className="text-muted-foreground">{t("delivery.empty")}</Text>}
      {batch && current && readiness && (
        <>
          <ScrollView horizontal contentContainerClassName="gap-2">
            {view.batches.map(({ current: option }) => (
              <Button
                key={option.id}
                size="sm"
                variant={current.id === option.id ? "default" : "outline"}
                onPress={() => setBatch(option.id)}
              >
                <Text>
                  {option.title} · {option.due_date}
                </Text>
              </Button>
            ))}
          </ScrollView>
          <Text className="text-lg font-semibold">{current.title}</Text>
          <Text>
            {current.due_date} · {t("delivery.version", { version: current.revision })} ·{" "}
            {t(
              current.state === "closed"
                ? "delivery.closed"
                : current.state === "open"
                  ? "delivery.open"
                  : "delivery.unavailable",
            )}
          </Text>
          <Text>{t("delivery.readiness", readiness)}</Text>
          {current.state === "open" &&
            readiness.accepted < readiness.total &&
            isPastDateOnly(current.due_date) && (
              <Text className="text-destructive">{t("delivery.overdue")}</Text>
            )}
          <Text className="text-sm text-muted-foreground">
            {t("delivery.baseline_delta", {
              original: batch.baseline.due_date,
              added: [...items.keys()].filter((key) => !previous.has(key)).length,
              removed: [...previous.keys()].filter((key) => !items.has(key)).length,
              changed: [...items].filter(([key, flag]) => previous.has(key) && previous.get(key) !== flag)
                .length,
            })}
          </Text>
          <View className="flex-row flex-wrap gap-2">
            <Button variant="outline" size="sm" onPress={() => open("history")}>
              <Text>{t("delivery.history")}</Text>
            </Button>
            {canEdit && (
              <>
                <Button variant="outline" size="sm" onPress={() => open("edit")}>
                  <Text>{t("delivery.edit")}</Text>
                </Button>
                {current.scope.length > 0 &&
                  view.batches.some(
                    (item) => item.current.id !== current.id && item.current.state === "open",
                  ) && (
                    <Button variant="outline" size="sm" onPress={() => open("move")}>
                      <Text>{t("delivery.move")}</Text>
                    </Button>
                  )}
                <Button
                  variant="outline"
                  size="sm"
                  disabled={readiness.total !== readiness.accepted}
                  onPress={() => open("complete")}
                >
                  <Text>{t("delivery.complete")}</Text>
                </Button>
              </>
            )}
          </View>
          {batch.risks.length > 0 && <Text className="font-semibold">{t("delivery.risks")}</Text>}
          {batch.risks.map((risk, index) => (
            <View key={index} className="gap-1">
              <Text>{phases[risk.kind] ?? t("delivery.unavailable")}</Text>
              {risk.issue_id && (
                <Text
                  accessibilityRole="link"
                  className="text-brand"
                  onPress={() => openIssue(risk.issue_id!)}
                >
                  {risk.identifier} {risk.title}
                </Text>
              )}
              {risk.reviewer_id && (
                <Text>{t("delivery.review_assignment", { name: getName("member", risk.reviewer_id) })}</Text>
              )}
              {!!risk.requirement_ids.length && (
                <Text className="text-sm text-muted-foreground">
                  {t("delivery.impacts", { count: risk.requirement_ids.length })}
                </Text>
              )}
            </View>
          ))}
          <Text className="font-semibold">{t("delivery.requirement")}</Text>
          {current.scope.map((item) => {
            const row = refs.get(item.issue_id);
            return (
              <Pressable
                key={item.issue_id}
                disabled={!row}
                accessibilityRole="button"
                className="min-h-12 gap-1 border-b border-border py-2"
                onPress={() => openIssue(item.issue_id)}
              >
                <Text>{row ? row.identifier + " · " + row.title : t("delivery.unavailable")}</Text>
                <Text className="text-sm text-muted-foreground">
                  {item.required && t("delivery.required") + " · "}
                  {row ? (phases[row.phase] ?? row.phase) : t("delivery.scope_moved")}
                </Text>
              </Pressable>
            );
          })}
        </>
      )}
      <Text className="font-semibold">{t("delivery.queue")}</Text>
      <Text>
        {t("delivery.acceptance_waiting", { count: view.acceptance_waiting })} ·{" "}
        {t("delivery.start_limit", { count: view.start_limit })}
      </Text>
      {view.queue.map((item) => (
        <Pressable
          key={item.id}
          accessibilityRole="button"
          className="min-h-12 justify-center"
          onPress={() => openIssue(item.id)}
        >
          <Text>
            {item.identifier} · {item.title}
          </Text>
          <Text className="text-sm text-muted-foreground">
            {t("delivery.impacts", { count: item.required_deliveries })} {item.due_date}
          </Text>
        </Pressable>
      ))}
      {view.handoffs.length > 0 && <Text className="font-semibold">{t("delivery.handoffs")}</Text>}
      {view.handoffs.map((item) => (
        <WorkflowHandoff key={item.id} ws={ws} slug={slug} handoff={item} showIssue />
      ))}
    </ScrollView>
  );
}
