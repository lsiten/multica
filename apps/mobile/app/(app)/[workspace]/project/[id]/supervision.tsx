import { useState } from "react";
import { Pressable, RefreshControl, ScrollView, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  deliveryGoalProgress,
  deliveryGoalStatus,
  supervisionFields,
  supervisionIssueReason,
  supervisionReason,
  validSupervision,
  type SupervisionDraft,
} from "@multica/core/projects/coordination";
import type { ProjectSupervisionConfig } from "@multica/core/types/project";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Text } from "@/components/ui/text";
import { TextField } from "@/components/ui/text-field";
import { api } from "@/data/api";
import { issueStatusListOptions } from "@/data/queries/issue-statuses";
import { projectDetailOptions } from "@/data/queries/projects";
import { useWorkspaceAccess } from "@/data/queries/workspace-access";
import { useDraftGuard } from "@/lib/use-draft-guard";
import { useIssueStatuses } from "@/lib/use-issue-statuses";
import { useT } from "@/lib/i18n";

const categories = ["ready", "unassigned", "executing", "review", "blocked", "paused", "stalled"] as const;
const reasons: Record<string, string> = {
  coordination_active: "active",
  coordination_queued: "queued",
  no_actionable_work: "healthy",
  work_released: "released",
  capacity_wait: "capacity",
  agent_capacity: "capacity",
  lead_capacity: "capacity",
  runtime_offline: "offline",
  runtime_upgrade_required: "upgrade",
  no_agent_lead: "no_lead",
  needs_human: "needs_human",
  no_verified_progress: "no_progress",
  missing_report: "no_progress",
  project_ended: "project_paused",
  authority_revoked: "permission",
  permission_denied: "permission",
  no_required_delivery: "no_required_delivery",
  delivery_complete: "delivery_complete",
  delivery_blocked: "delivery_blocked",
  awaiting_acceptance: "awaiting_acceptance",
};

export default function ProjectSupervisionScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { ws, slug, admin, userId } = useWorkspaceAccess();
  const project = useQuery(projectDetailOptions(ws, id));
  const { t } = useT("projects");
  if (project.isPending) return <Text className="p-4">{t("supervision.loading")}</Text>;
  if (!ws || !slug || project.data?.id !== id || project.isError) {
    return (
      <Button className="m-4" onPress={() => void project.refetch()}>
        <Text>{t("supervision.retry")}</Text>
      </Button>
    );
  }
  return (
    <Supervision
      key={JSON.stringify([ws, id, userId, admin])}
      ws={ws}
      slug={slug}
      id={id}
      title={project.data.title}
      canManage={admin && !project.data.archived_at}
      hasLead={project.data.lead_type === "agent"}
    />
  );
}

function Supervision({
  ws,
  slug,
  id,
  title,
  canManage,
  hasLead,
}: {
  ws: string;
  slug: string;
  id: string;
  title: string;
  canManage: boolean;
  hasLead: boolean;
}) {
  const { t } = useT("projects");
  const client = useQueryClient();
  const queryKey = ["project-supervision", ws, id];
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => api.projectSupervision(ws, id, signal),
    refetchInterval: 30_000,
    staleTime: 0,
  });
  const [draft, setDraft] = useState<SupervisionDraft | null>(null);
  const [filter, setFilter] = useState<string | null>(null);
  const change = useMutation({
    mutationFn: (input: SupervisionDraft | "check") => api.projectSupervision(ws, id, undefined, input),
    onSuccess: (view, input) => {
      client.setQueryData(queryKey, view);
      if (input !== "check") setDraft(null);
    },
    onError: () => {
      void query.refetch();
    },
  });
  useDraftGuard(!!draft, change.isPending, t("supervision.unsaved"));
  const view = query.data;
  if (!view)
    return query.isPending ? (
      <Text className="p-4">{t("supervision.loading")}</Text>
    ) : (
      <Button className="m-4" onPress={() => void query.refetch()}>
        <Text>{t("supervision.retry")}</Text>
      </Button>
    );
  const conflict = !!draft && view.revision !== draft.revision;
  const pending = change.isPending;
  const reason = supervisionReason(view);
  const progress = deliveryGoalProgress(view.snapshot);
  const goalStatus = deliveryGoalStatus(view.snapshot);
  return (
    <ScrollView
      className="flex-1 bg-background"
      contentContainerClassName="gap-4 p-4 pb-12"
      keyboardShouldPersistTaps="handled"
      refreshControl={
        <RefreshControl refreshing={query.isRefetching} onRefresh={() => void query.refetch()} />
      }
    >
      <Text className="text-lg font-semibold">{title}</Text>
      <Text>{t("supervision." + (view.enabled ? (reasons[reason] ?? "waiting") : "disabled"))}</Text>
      {view.enabled && view.config.goal_mode && (
        <View className="gap-1">
          <Text className="font-medium">{t(view.config.goal_mode === "delivery" ? "supervision.focus_required" : "supervision.whole_project")}</Text>
          {progress && <Text>{t("delivery.readiness", progress)}</Text>}
          {view.config.goal_mode === "delivery" && goalStatus && goalStatus !== reason && (
            <Text>{t("supervision." + reasons[goalStatus])}</Text>
          )}
          {!!view.snapshot.acceptance_waiting && <Text>{t("supervision.acceptance_status", {
            waiting: view.snapshot.acceptance_waiting, requested: view.snapshot.acceptance_requested ?? 0,
          })}</Text>}
          {view.config.goal_mode === "delivery" && !!view.snapshot.excluded_issues && (
            <Text className="text-sm text-muted-foreground">{t("supervision.excluded", { count: view.snapshot.excluded_issues })}</Text>
          )}
        </View>
      )}
      {query.isError && <Text className="text-destructive">{t("supervision.unavailable")}</Text>}
      {canManage &&
        (draft ? (
          <>
            <Policy
              ws={ws}
              hasLead={hasLead}
              draft={draft}
              disabled={pending || conflict}
              update={(patch) => {
                setDraft({ ...draft, ...patch });
                change.reset();
              }}
            />
            {(change.isError || conflict) && (
              <Text accessibilityRole="alert" className="text-destructive">
                {t("supervision.save_failed")}
              </Text>
            )}
            {!validSupervision(draft.config) && (
              <Text accessibilityRole="alert" className="text-destructive">
                {t("supervision.invalid")}
              </Text>
            )}
            <Button
              disabled={pending || query.isError || conflict || !validSupervision(draft.config)}
              onPress={() => change.mutate(draft)}
            >
              <Text>{t("supervision.save")}</Text>
            </Button>
            <Button
              variant="outline"
              disabled={pending}
              onPress={() => {
                setDraft(null);
                change.reset();
              }}
            >
              <Text>{t("supervision.cancel")}</Text>
            </Button>
          </>
        ) : (
          <>
            <Button
              variant="outline"
              disabled={pending || query.isError}
              onPress={() => {
                change.reset();
                setDraft({ enabled: view.enabled, config: view.config, revision: view.revision });
              }}
            >
              <Text>{t("supervision.configure")}</Text>
            </Button>
            {view.enabled && (
              <Button disabled={pending || query.isError} onPress={() => change.mutate("check")}>
                <Text>{t(reason === "needs_human" ? "supervision.check_again" : "supervision.check")}</Text>
              </Button>
            )}
            {change.isError && (
              <Text accessibilityRole="alert" className="text-destructive">
                {t("supervision.check_failed")}
              </Text>
            )}
          </>
        ))}
      {view.enabled && (
        <>
          {!!view.last_result.summary && <Text selectable>{view.last_result.summary}</Text>}
          {!!view.last_result.wait_reason && <Text selectable>{view.last_result.wait_reason}</Text>}
          {view.last_checked_at && (
            <Text className="text-sm text-muted-foreground">
              {t("supervision.last_check")} {new Date(view.last_checked_at).toLocaleString()}
            </Text>
          )}
          {view.next_check_at && (
            <Text className="text-sm text-muted-foreground">
              {t("supervision.next_check")} {new Date(view.next_check_at).toLocaleString()}
            </Text>
          )}
          {view.dirty_version > view.handled_version && <Text>{t("supervision.pending")}</Text>}
          <View className="flex-row flex-wrap gap-2">
            {categories.map(
              (key) =>
                view.snapshot.counts[key] > 0 && (
                  <Button
                    key={key}
                    size="sm"
                    variant={filter === key ? "default" : "outline"}
                    onPress={() => setFilter(filter === key ? null : key)}
                  >
                    <Text>
                      {t("supervision." + key)} · {view.snapshot.counts[key]}
                    </Text>
                  </Button>
                ),
            )}
          </View>
          {view.snapshot.issues
            .filter((item) => !filter || filter === item.category)
            .map((issue) => (
              <Pressable
                key={issue.id}
                className="min-h-12 justify-center gap-1 border-b border-border py-2"
                onPress={() => router.push(`/${slug}/issue/${issue.id}`)}
                accessibilityRole="button"
              >
                <Text>
                  {issue.identifier} · {issue.title}
                </Text>
                <Text className="text-sm text-muted-foreground">
                  {t("supervision." + (supervisionIssueReason(issue.reason) ?? issue.category), { defaultValue: issue.category })}
                </Text>
              </Pressable>
            ))}
        </>
      )}
    </ScrollView>
  );
}

function Policy({
  ws,
  hasLead,
  draft,
  disabled,
  update,
}: {
  ws: string;
  hasLead: boolean;
  draft: SupervisionDraft;
  disabled: boolean;
  update: (patch: Partial<SupervisionDraft>) => void;
}) {
  const { t } = useT("projects");
  const { labelOf } = useIssueStatuses();
  const statuses = useQuery(issueStatusListOptions(ws));
  const config = draft.config;
  const patch = (fields: Partial<ProjectSupervisionConfig>) => update({ config: { ...config, ...fields } });
  const eligible = (statuses.data ?? []).filter(
    (s) => s.category === "unstarted" && s.key !== "backlog" && s.key !== "triage" && !s.archived_at,
  );
  const toggle = (label: string, checked: boolean, onChange: (next: boolean) => void) => (
    <View key={label} className="min-h-12 flex-row items-center gap-3">
      <Text className="flex-1">{label}</Text>
      <Switch accessibilityLabel={label} disabled={disabled} checked={checked} onCheckedChange={onChange} />
    </View>
  );
  return (
    <>
      {toggle(t("supervision.enable"), draft.enabled, (enabled) => update({ enabled }))}
      {!hasLead && <Text className="text-sm text-muted-foreground">{t("supervision.no_lead")}</Text>}
      {config.goal_mode && <>
        {toggle(t("supervision.focus_required"), config.goal_mode === "delivery", enabled =>
          patch({ goal_mode: enabled ? "delivery" : "project" }))}
        <Text className="text-sm text-muted-foreground">{t("supervision.goal_help")}</Text>
      </>}
      {toggle(t("supervision.auto_advance"), config.auto_advance, (auto_advance) => patch({ auto_advance }))}
      <Text className="text-sm text-muted-foreground">{t("supervision.auto_help")}</Text>
      {supervisionFields.map((field) => (
        <View key={field} className="flex-row items-center gap-3">
          <Text className="flex-1">{t("supervision.fields." + field)}</Text>
          <TextField
            className="w-24"
            editable={!disabled}
            value={config[field] ? String(config[field]) : ""}
            accessibilityLabel={t("supervision.fields." + field)}
            keyboardType="number-pad"
            onChangeText={(value) => {
              if (/^\d{0,6}$/.test(value)) patch({ [field]: Number(value) });
            }}
          />
        </View>
      ))}
      <Text className="font-semibold">{t("supervision.ready_statuses")}</Text>
      {statuses.isError && (
        <Button variant="outline" onPress={() => void statuses.refetch()}>
          <Text>{t("supervision.retry")}</Text>
        </Button>
      )}
      {Array.from(new Set([...eligible.map((s) => s.key), ...config.ready_statuses])).map((key) =>
        toggle(labelOf(key), config.ready_statuses.includes(key), (checked) =>
          patch({
            ready_statuses: checked
              ? [...config.ready_statuses, key]
              : config.ready_statuses.filter((value) => value !== key),
          }),
        ),
      )}
    </>
  );
}
