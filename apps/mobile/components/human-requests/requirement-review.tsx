import { useState } from "react";
import { ScrollView, View } from "react-native";
import { router } from "expo-router";
import { useQuery } from "@tanstack/react-query";
import { initialPlanDraft, reviewPlan } from "@multica/core/human-requests/requirements";
import type { HumanRequest } from "@multica/core/types";
import { AutosizeTextArea } from "@/components/ui/autosize-textarea";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { TextField } from "@/components/ui/text-field";
import { Switch } from "@/components/ui/switch";
import { api, ApiError } from "@/data/api";
import { useActorLookup } from "@/data/use-actor-name";
import { useWorkspaceStore } from "@/data/workspace-store";
import { useT } from "@/lib/i18n";
import { useIssueStatuses } from "@/lib/use-issue-statuses";

export function useIssueVersion(issueId: string | null, revision?: number) {
  const ws = useWorkspaceStore((s) => s.currentWorkspaceId);
  return useQuery({
    queryKey: ["requirements", ws, issueId, "version", revision],
    queryFn: ({ signal }) => api.issueContentVersion(ws!, issueId!, revision!, signal),
    enabled: !!ws && !!issueId && !!revision,
    staleTime: Infinity,
    retry: false,
  });
}

export function useReviewDocuments(request: HumanRequest, enabled: boolean) {
  const review = enabled ? request.payload.requirement_review : null;
  const current = useIssueVersion(request.issue_id, review?.revision);
  const different = !!review?.base_revision && review.revision !== review.base_revision;
  const base = useIssueVersion(request.issue_id, different ? review.base_revision : undefined);
  const missingBase = base.error instanceof ApiError && base.error.status === 404;
  const ready =
    !!review && !!request.issue_id && current.isSuccess && (!different || base.isSuccess || missingBase);
  return { current, base, different, missingBase, ready };
}

export function RequirementReview({
  request,
  choice,
  docs,
}: {
  request: HumanRequest;
  choice: string;
  docs: ReturnType<typeof useReviewDocuments>;
}) {
  const { t } = useT("issues");
  const { labelOf } = useIssueStatuses();
  const slug = useWorkspaceStore((s) => s.currentWorkspaceSlug);
  const payload = request.payload;
  const review = payload.requirement_review;
  if (!review || !request.issue_id)
    return (
      <Text accessibilityRole="alert" className="text-destructive">
        {t("requirement.review_stale")}
      </Text>
    );
  const { current, base, different, missingBase, ready } = docs;
  const targets = new Map(review.targets?.map((target) => [target.id, target]));
  const open = (id: string) => slug && router.push(`/${slug}/issue/${id}`);
  return (
    <View className="gap-2">
      {different && (
        <Text className="font-medium">
          {t("requirement.review_compare", { base: review.base_revision, revision: review.revision })}
        </Text>
      )}
      {different && base.data && (
        <>
          <Text>{t("requirement.baseline_version", { revision: review.base_revision })}</Text>
          <ScrollView className="max-h-60" nestedScrollEnabled>
            <Text selectable>{base.data.content}</Text>
          </ScrollView>
        </>
      )}
      {different && missingBase && (
        <Text className="text-muted-foreground">{t("requirement.base_missing")}</Text>
      )}
      <Text className="font-semibold">{t("requirement.review_version", { revision: review.revision })}</Text>
      {current.data && (
        <ScrollView className="max-h-60" nestedScrollEnabled>
          <Text selectable>{current.data.content}</Text>
        </ScrollView>
      )}
      {!ready &&
        (current.isError || base.isError ? (
          <Button
            variant="outline"
            onPress={() => {
              void current.refetch();
              if (different) void base.refetch();
            }}
          >
            <Text>{t("requirement.reload")}</Text>
          </Button>
        ) : (
          <Text>{t("requirement.loading_review")}</Text>
        ))}
      {payload.affected_scope && <Text>{t("requirement.scope_" + payload.affected_scope)}</Text>}
      {payload.acceptance_checks?.map((check, index) => (
        <View key={index} className="gap-2 rounded-md border border-border p-3">
          <Text className="font-semibold">{check.label}</Text>
          {check.needs_recheck && <Text>{t("requirement.evidence_recheck")}</Text>}
          <Text selectable>{check.evidence}</Text>
          {check.issue_ids.map(
            (id) =>
              targets.has(id) && (
                <Text key={id} accessibilityRole="link" className="text-brand" onPress={() => open(id)}>
                  {targets.get(id)?.title}
                </Text>
              ),
          )}
        </View>
      ))}
      {review.targets?.map((target) => (
        <View key={target.id} className="gap-1 border-b border-border py-2">
          <Text accessibilityRole="link" className="text-brand" onPress={() => open(target.id)}>
            #{target.number} · {target.title}
          </Text>
          <Text className="text-sm">
            {labelOf(target.status)}{" "}
            {target.attachments ? t("requirement.delivery_files", { count: target.attachments }) : ""}
          </Text>
          {target.run_id && (
            <Button
              variant="outline"
              size="sm"
              onPress={() =>
                slug &&
                router.push({
                  pathname: "/[workspace]/issue/[id]/run/[taskId]",
                  params: { workspace: slug, id: target.id, taskId: target.run_id! },
                })
              }
            >
              <Text>{t("requirement.delivery_run")}</Text>
            </Button>
          )}
        </View>
      ))}
      {["redo", "cancel", "adjust", "keep"].includes(choice) && (
        <Text>{t("requirement.impact_" + choice)}</Text>
      )}
    </View>
  );
}

export function BreakdownReview({
  request,
  disabled,
  submit,
}: {
  request: HumanRequest;
  disabled: boolean;
  submit: (value: string) => void;
}) {
  const { t } = useT("issues");
  const { getName } = useActorLookup();
  const slug = useWorkspaceStore((s) => s.currentWorkspaceSlug);
  const plan = request.payload.requirement_plan ?? [];
  const [draft, setDraft] = useState(() => initialPlanDraft(plan));
  const { valid, answer, missing, tooLarge, titles } = reviewPlan(plan, draft);
  return (
    <View className="gap-3">
      {plan.map((item) => {
        const value = draft[item.key];
        const owner =
          item.owner === "agent"
            ? getName("agent", request.agent_id)
            : item.owner === "member"
              ? getName("member", request.recipient_id)
              : t("requirement.plan_unassigned");
        return (
          <View key={item.key} className="gap-2 rounded-lg border border-border p-3">
            {item.existing_issue_id ? (
              <Text
                accessibilityRole="link"
                className="text-brand"
                onPress={() => {
                  if (slug) router.push(`/${slug}/issue/${item.existing_issue_id}`);
                }}
              >
                {t("requirement.plan_existing", { title: item.title })}
              </Text>
            ) : (
              value && (
                <View className="min-h-12 flex-row items-center gap-2">
                  <TextField
                    className="flex-1"
                    editable={!disabled && value.include}
                    maxLength={180}
                    value={value.title}
                    accessibilityLabel={t("requirement.plan_title", { title: item.title })}
                    onChangeText={(title) => setDraft({ ...draft, [item.key]: { ...value, title } })}
                  />
                  <Switch
                    checked={value.include}
                    disabled={disabled}
                    accessibilityLabel={t("requirement.plan_include", { title: item.title })}
                    onCheckedChange={(include) =>
                      setDraft({ ...draft, [item.key]: { ...value, include, start: include && value.start } })
                    }
                  />
                </View>
              )
            )}
            <Text className="text-sm text-muted-foreground">{owner}</Text>
            {value?.include ? (
              (["deliverable", "acceptance"] as const).map((field) => {
                const label =
                  field === "deliverable"
                    ? t("requirement.plan_deliverable_label")
                    : t("requirement.plan_acceptance_label");
                return (
                  <View key={field} className="gap-2">
                    <Text>{label}</Text>
                    <AutosizeTextArea
                      editable={!disabled}
                      maxLength={800}
                      accessibilityLabel={label}
                      value={value[field]}
                      onChangeText={(text) => setDraft({ ...draft, [item.key]: { ...value, [field]: text } })}
                    />
                  </View>
                );
              })
            ) : (
              <>
                <Text>{value?.deliverable ?? item.deliverable}</Text>
                <Text>
                  {t("requirement.plan_acceptance", { text: value?.acceptance ?? item.acceptance })}
                </Text>
              </>
            )}
            {!!item.depends_on.length && (
              <Text className="text-sm text-muted-foreground">
                {t("requirement.plan_depends", {
                  tasks: item.depends_on.map((key) => titles.get(key) ?? key).join(" · "),
                })}
              </Text>
            )}
            {value?.include && item.owner === "agent" && (
              <View className="min-h-12 flex-row items-center gap-3">
                <Text className="flex-1">{t("requirement.plan_start")}</Text>
                <Switch
                  disabled={disabled}
                  accessibilityLabel={t("requirement.plan_start")}
                  checked={value.start}
                  onCheckedChange={(start) => setDraft({ ...draft, [item.key]: { ...value, start } })}
                />
              </View>
            )}
          </View>
        );
      })}
      {!plan.length && <Text className="text-destructive">{t("requirement.review_stale")}</Text>}
      {missing && <Text className="text-destructive">{t("requirement.plan_missing")}</Text>}
      {tooLarge && <Text className="text-destructive">{t("requirement.plan_too_large")}</Text>}
      <Button disabled={!valid || disabled} onPress={() => submit(answer)}>
        <Text>{request.payload.action_label}</Text>
      </Button>
    </View>
  );
}
