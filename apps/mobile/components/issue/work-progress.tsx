import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, RefreshControl, ScrollView, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { randomUUID } from "expo-crypto";
import type {
  ProgressAction,
  ProgressEntry,
  ProgressFilters,
  ProgressIssueRef,
  ProgressRequest,
  ProgressScope,
} from "@multica/core/types/issue-progress";
import {
  progressActionCurrent,
  progressActionScope,
  progressFilters,
  progressGroups,
} from "@multica/core/issue-progress/projection";
import { HumanRequestCard } from "@/components/human-requests/human-request-card";
import { WorkflowHandoff } from "@/components/project/workflow-handoff";
import { AutosizeTextArea } from "@/components/ui/autosize-textarea";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Text } from "@/components/ui/text";
import { api, ApiError } from "@/data/api";
import { agentListOptions } from "@/data/queries/agents";
import { handoffOptions } from "@/data/queries/delivery";
import { issueKeys } from "@/data/queries/issue-keys";
import { memberListOptions } from "@/data/queries/members";
import { squadListOptions } from "@/data/queries/squads";
import { useWorkspaceAccess } from "@/data/queries/workspace-access";
import { useActorLookup } from "@/data/use-actor-name";
import { useT } from "@/lib/i18n";
import { useDraftGuard } from "@/lib/use-draft-guard";

export function WorkProgress({ type }: { type: ProgressScope["type"] }) {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { ws, userId, slug, member, loading } = useWorkspaceAccess();
  const { t } = useT("projects");
  if (loading) return <Text className="p-4">{t("work_progress.loading")}</Text>;
  if (!ws || !id || !slug || !userId || !member)
    return <Text className="p-4">{t("work_progress.unavailable")}</Text>;
  return (
    <Progress
      key={JSON.stringify([ws, id, userId, type])}
      ws={ws}
      user={userId}
      slug={slug}
      scope={{ type, id }}
    />
  );
}

function Progress({
  ws,
  user,
  scope,
  slug,
}: {
  ws: string;
  user: string;
  slug: string;
  scope: ProgressScope;
}) {
  const { t } = useT("projects");
  const [filters, setFilters] = useState<ProgressFilters>({ filter: "all" });
  const [byActor, setByActor] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const client = useQueryClient();
  const queryKey = useMemo(
    () => ["issue-progress", ws, user, scope.type, scope.id, filters],
    [ws, user, scope.type, scope.id, filters],
  );
  const result = useInfiniteQuery({
    queryKey,
    queryFn: ({ pageParam, signal }) => api.workProgress(ws, scope, filters, pageParam, signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => (page.has_more ? (page.next_cursor ?? undefined) : undefined),
    refetchInterval: 30_000,
    staleTime: 15_000,
    refetchOnMount: "always",
    retry: false,
  });
  const issue = scope.type === "issue";
  const handoff = useQuery({ ...handoffOptions(ws, scope.id), enabled: issue });
  const reset = useRef<Error | null>(null);
  useEffect(() => {
    if (
      result.error instanceof ApiError &&
      result.error.status === 409 &&
      result.error !== reset.current &&
      result.data
    ) {
      reset.current = result.error;
      void client.resetQueries({ queryKey, exact: true });
    }
  }, [client, queryKey, result.error, result.data]);
  const view = result.data?.pages[0];
  const { entries, groups } = progressGroups(result.data?.pages ?? []);
  const dirty = !!editing;
  const projectRequests =
    filters.filter === "requirements"
      ? []
      : view?.project_requests.filter((r) => !filters.mine || r.needs_me);
  const rows = [...(view?.root ? [view.root] : []), ...entries];
  const opened = rows.find((entry) => entry.issue.id === editing);
  const [pinned, setPinned] = useState<ProgressEntry | null>(null);
  const select = (entry: ProgressEntry | null) => {
    setEditing(entry?.issue.id ?? null);
    setPinned(entry);
  };
  return (
    <ScrollView
      className="flex-1 bg-background"
      contentContainerClassName="gap-3 p-4 pb-12"
      keyboardShouldPersistTaps="handled"
      refreshControl={
        <RefreshControl refreshing={result.isRefetching} onRefresh={() => void result.refetch()} />
      }
    >
      {issue && handoff.data && (
        <WorkflowHandoff key={handoff.data.id} handoff={handoff.data} ws={ws} slug={slug} />
      )}
      {issue && handoff.isError && (
        <Button variant="outline" onPress={() => void handoff.refetch()}>
          <Text>{t("delivery.handoff_unavailable")}</Text>
        </Button>
      )}
      {!issue && (
        <Button
          variant="outline"
          onPress={() =>
            router.push({
              pathname: "/[workspace]/project/[id]/supervision",
              params: { workspace: slug, id: scope.id },
            })
          }
        >
          <Text>{t("supervision.title")}</Text>
        </Button>
      )}
      {view && (
        <View className="gap-1">
          <Text className="font-semibold">{t("work_progress.summary")}</Text>
          <Text>
            {t("work_progress.done", { count: view.summary.done })} ·{" "}
            {t("work_progress.closed", { count: view.summary.closed })} ·{" "}
            {t("work_progress.open", { count: view.summary.open })}
          </Text>
          <Text className="text-sm text-muted-foreground">
            {t("work_progress.open_breakdown", {
              leaf: view.summary.open_leaf,
              parent: view.summary.open_parent,
            })}
          </Text>
          {!view.complete && <Text>{t("work_progress.incomplete")}</Text>}
          <Text className="text-sm text-muted-foreground">
            {t("work_progress.updated", { time: new Date(view.as_of).toLocaleString() })}
          </Text>
        </View>
      )}
      {pinned && (
        <ProgressDetails
          ws={ws}
          slug={slug}
          item={opened ?? pinned}
          stale={!opened || result.isError}
          leave={() => select(null)}
        />
      )}
      {!dirty && (
        <>
          <ScrollView horizontal contentContainerClassName="gap-2">
            {progressFilters.map((filter) => (
              <Button
                size="sm"
                key={filter}
                variant={filters.filter === filter ? "default" : "outline"}
                onPress={() => setFilters({ ...filters, filter })}
              >
                <Text>{t("work_progress.filters." + filter)}</Text>
              </Button>
            ))}
          </ScrollView>
          <View className="min-h-12 flex-row items-center gap-2">
            <Button variant="outline" size="sm" onPress={() => setByActor(!byActor)}>
              <Text>{t("work_progress.assignee")}</Text>
            </Button>
            <Text className="flex-1 text-right">{t("work_progress.mine")}</Text>
            <Switch
              checked={!!filters.mine}
              accessibilityLabel={t("work_progress.mine")}
              onCheckedChange={(mine) => setFilters({ ...filters, mine })}
            />
          </View>
          {(byActor || filters.assignee_id) && <Assignees ws={ws} filters={filters} update={setFilters} />}
          {view?.root && <Summary key={view.root.issue.id} entry={view.root} select={select} />}
          {projectRequests?.map((request) => (
            <Decision key={request.id} request={request} />
          ))}
          {groups.map((group) => (
            <View key={group[0]?.group?.id ?? group[0]?.issue.id} className="gap-1">
              {group[0]?.group && <IssueLink slug={slug} issue={group[0].group} />}
              {group.map((entry) => (
                <Summary key={entry.issue.id} entry={entry} select={select} />
              ))}
            </View>
          ))}
          {view && !entries.length && !projectRequests?.length && (
            <Text className="text-muted-foreground">
              {t(
                filters.filter !== "all" || filters.mine || filters.assignee_id
                  ? "work_progress.no_match"
                  : issue
                    ? "work_progress.no_remaining"
                    : "work_progress.no_attention",
              )}
            </Text>
          )}
          {view && (
            <Text className="text-sm text-muted-foreground">
              {t("work_progress.showing", { shown: entries.length, total: view.filtered_total })}
            </Text>
          )}
          {result.hasNextPage && (
            <Button
              variant="outline"
              disabled={result.isFetchingNextPage}
              onPress={() => void result.fetchNextPage()}
            >
              <Text>{t("work_progress.load_more")}</Text>
            </Button>
          )}
        </>
      )}
      {result.isPending && <Text>{t("work_progress.loading")}</Text>}
      {result.isError && (
        <View className="gap-2">
          <Text className="text-destructive">{t("work_progress.unavailable")}</Text>
          <Button variant="outline" onPress={() => void result.refetch()}>
            <Text>{t("work_progress.retry")}</Text>
          </Button>
        </View>
      )}
    </ScrollView>
  );
}

function Assignees({
  ws,
  filters,
  update,
}: {
  ws: string;
  filters: ProgressFilters;
  update: (next: ProgressFilters) => void;
}) {
  const { t } = useT("projects");
  const members = useQuery(memberListOptions(ws));
  const agents = useQuery(agentListOptions(ws));
  const squads = useQuery(squadListOptions(ws));
  const rows = [
    ...(members.data ?? []).map((item) => ({ type: "member" as const, id: item.user_id, name: item.name })),
    ...(agents.data ?? []).map((item) => ({ type: "agent" as const, id: item.id, name: item.name })),
    ...(squads.data ?? []).map((item) => ({ type: "squad" as const, id: item.id, name: item.name })),
  ];
  return (
    <ScrollView horizontal contentContainerClassName="gap-2">
      <Button
        size="sm"
        variant={filters.assignee_id ? "outline" : "default"}
        onPress={() => update({ ...filters, assignee_type: undefined, assignee_id: undefined })}
      >
        <Text>{t("work_progress.all_assignees")}</Text>
      </Button>
      {rows.map((item) => (
        <Button
          key={item.type + item.id}
          size="sm"
          variant={
            filters.assignee_type === item.type && filters.assignee_id === item.id ? "default" : "outline"
          }
          onPress={() => update({ ...filters, assignee_type: item.type, assignee_id: item.id })}
        >
          <Text>
            {t("work_progress." + item.type + "s")} · {item.name}
          </Text>
        </Button>
      ))}
    </ScrollView>
  );
}

function Summary({ entry, select }: { entry: ProgressEntry; select: (entry: ProgressEntry) => void }) {
  const { t } = useT("projects");
  const { getName } = useActorLookup();
  const type = entry.assignee_type;
  return (
    <Pressable
      accessibilityRole="button"
      onPress={() => select(entry)}
      className="gap-1 border-b border-border py-3 active:opacity-60"
    >
      <Text className="font-semibold">
        {entry.issue.identifier} · {entry.issue.title}
      </Text>
      <Text className="text-sm text-muted-foreground">
        {entry.issue.status_name || entry.issue.status} ·{" "}
        {entry.assignee_id && (type === "member" || type === "agent" || type === "squad")
          ? getName(type, entry.assignee_id)
          : t("work_progress.no_assignee")}
      </Text>
      {entry.next_step?.summary && <Text numberOfLines={3}>{entry.next_step.summary}</Text>}
      {entry.reasons.map((reason) => (
        <Text key={reason} className="text-sm">
          {t("work_progress.reasons." + reason, { defaultValue: reason })}
        </Text>
      ))}
      {(entry.stage !== null || entry.due_date) && (
        <Text className="text-sm text-muted-foreground">
          {entry.stage !== null && t("work_progress.stage", { stage: entry.stage })}{" "}
          {entry.due_date && t("work_progress.due", { date: entry.due_date })}
        </Text>
      )}
    </Pressable>
  );
}

function IssueLink({ slug, issue }: { slug: string; issue: ProgressIssueRef }) {
  return (
    <Pressable
      accessibilityRole="link"
      onPress={() => router.push(`/${slug}/issue/${issue.id}`)}
      className="min-h-11 justify-center"
    >
      <Text className="font-medium text-brand">
        {issue.identifier} · {issue.title}
      </Text>
    </Pressable>
  );
}

function Decision({ request }: { request: ProgressRequest }) {
  const { t } = useT("projects");
  const { getName } = useActorLookup();
  return request.needs_me ? (
    <HumanRequestCard requestId={request.id} />
  ) : (
    <Text>{t("work_progress.waiting_member", { member: getName("member", request.recipient_id) })}</Text>
  );
}

const allowedActions = ["continue", "inspect_continue", "provide_info", "review", "rerun", "member_work"];
function ProgressDetails({
  ws,
  slug,
  item,
  stale,
  leave,
}: {
  ws: string;
  slug: string;
  item: ProgressEntry;
  stale: boolean;
  leave: () => void;
}) {
  const { t } = useT("projects");
  const { getName } = useActorLookup();
  const [opened, setOpened] = useState<{ action: ProgressAction; scope: string; missing: string[] }>();
  const [text, setText] = useState("");
  const [fields, setFields] = useState<Record<string, string>>({});
  const key = useRef<{ signature: string; id: string } | null>(null);
  const client = useQueryClient();
  const issueId = item.issue.id;
  const changed = stale || (!!opened && !progressActionCurrent(item, opened.scope));
  const action = opened?.action.kind;
  const required = action === "provide_info" ? (opened?.missing ?? []) : [];
  const supplied = required.length
    ? required.map((name) => name + ": " + (fields[name] ?? "").trim()).join("\n")
    : text.trim();
  const valid = required.length
    ? required.every((field) => !!fields[field]?.trim())
    : !!supplied || (action !== "provide_info" && action !== "member_work");
  const submit = useMutation({
    mutationFn: async (verdict?: "accept" | "changes") => {
      if (!opened || !action || !item.revision || changed || !valid || !allowedActions.includes(action))
        throw new Error("Progress changed");
      if (action === "member_work") {
        const comment = await api.createComment(issueId, supplied, { workspaceId: ws });
        if (!comment.id) throw new Error("Unconfirmed comment");
        return "recorded";
      }
      const signature = JSON.stringify([opened.scope, supplied, verdict]);
      if (key.current?.signature !== signature) key.current = { signature, id: randomUUID() };
      const result = await api.progressAction(ws, issueId, {
        kind: action,
        key: key.current.id,
        issue_revision: item.revision,
        run_id: item.run?.id ?? "",
        ...(supplied ? { text: supplied } : {}),
        ...(verdict ? { verdict } : {}),
      });
      return result.task_id ? "queued" : result.status === "recorded" ? "recorded" : "accepted";
    },
    onSuccess: () => {
      setOpened(undefined);
      setText("");
      setFields({});
      key.current = null;
    },
    onSettled: () =>
      Promise.all([
        client.invalidateQueries({ queryKey: ["issue-progress", ws] }),
        client.invalidateQueries({ queryKey: issueKeys.all(ws) }),
        client.invalidateQueries({ queryKey: ["project-delivery", ws] }),
      ]),
  });
  useDraftGuard(!!opened && !!supplied, submit.isPending, t("form.discard_title"));
  const open = (choice: ProgressAction) => {
    if (!choice.enabled || stale || submit.isPending) return;
    if (choice.kind === "assign" && item.revision) {
      router.push({
        pathname: "/[workspace]/issue/[id]/picker/assignee",
        params: { workspace: slug, id: issueId, revision: String(item.revision) },
      });
    } else if (choice.kind === "open_blocker" && choice.target_issue_id) {
      router.push(`/${slug}/issue/${choice.target_issue_id}`);
    } else if (choice.kind === "resolve_runtime") {
      const agentId =
        choice.actor_type === "agent"
          ? choice.actor_id
          : item.assignee_type === "agent"
            ? item.assignee_id
            : null;
      if (agentId)
        router.push({ pathname: "/[workspace]/more/agent/[id]", params: { workspace: slug, id: agentId } });
      else router.push({ pathname: "/[workspace]/more/runtimes", params: { workspace: slug } });
    } else if (allowedActions.includes(choice.kind)) {
      setOpened({
        action: choice,
        scope: progressActionScope(item, choice),
        missing: item.next_step?.missing ?? [],
      });
      submit.reset();
      setText("");
      setFields({});
      key.current = null;
    }
  };
  const actor = item.next_step?.actor_type;
  return (
    <View className="gap-3">
      {!opened && (
        <Button variant="outline" onPress={leave}>
          <Text>{t("common:actions.back")}</Text>
        </Button>
      )}
      {item.path.length > 0 && (
        <Text className="text-sm text-muted-foreground">
          {item.path.map((row) => row.identifier).join(" → ")}
        </Text>
      )}
      <IssueLink slug={slug} issue={item.issue} />
      {item.next_step && (
        <>
          <Text selectable>{item.next_step.summary}</Text>
          {item.next_step.actor_id && (actor === "member" || actor === "agent" || actor === "squad") && (
            <Text>
              {t("work_progress.action_actor")} · {getName(actor, item.next_step.actor_id)}
            </Text>
          )}
          {item.next_step.evidence?.map((line, i) => (
            <Text selectable key={i} className="text-sm">
              {line}
            </Text>
          ))}
        </>
      )}
      {item.waiting_children > 0 && (
        <Text>{t("work_progress.waiting_children", { count: item.waiting_children })}</Text>
      )}
      {item.blocked_issue_count > 0 && (
        <Text>{t("work_progress.blocks", { count: item.blocked_issue_count })}</Text>
      )}
      {item.direct_blockers.length > 0 && (
        <Text className="font-semibold">{t("work_progress.direct_blockers")}</Text>
      )}
      {item.direct_blockers.map((ref) => (
        <IssueLink key={ref.id} slug={slug} issue={ref} />
      ))}
      {item.root_blockers.length > 0 && (
        <Text className="font-semibold">{t("work_progress.root_blockers")}</Text>
      )}
      {item.root_blockers.map((ref) => (
        <IssueLink key={ref.id} slug={slug} issue={ref} />
      ))}
      {item.run && (
        <>
          {!!item.run.summary && <Text selectable>{item.run.summary}</Text>}
          <Button
            variant="outline"
            onPress={() =>
              router.push({
                pathname: "/[workspace]/issue/[id]/run/[taskId]",
                params: { workspace: slug, id: issueId, taskId: item.run!.id },
              })
            }
          >
            <Text>{t("work_progress.view_run")}</Text>
          </Button>
        </>
      )}
      {item.requests.map((request) => (
        <Decision key={request.id} request={request} />
      ))}
      {changed && (
        <Text accessibilityRole="alert" className="text-destructive">
          {t("work_progress.action_changed")}
        </Text>
      )}
      {!opened &&
        !stale &&
        item.actions
          ?.filter((entry) => entry.kind !== "respond" && entry.kind !== "manual")
          .map((choice, index) => {
            const name =
              choice.kind === "resolve_runtime"
                ? "runtime"
                : choice.kind === "open_blocker"
                  ? "blocker"
                  : choice.kind;
            return (
              <Button
                key={choice.kind + index}
                variant="outline"
                onPress={() => open(choice)}
                disabled={submit.isPending || !choice.enabled || choice.kind === "unknown"}
              >
                <Text>
                  {t("work_progress.action_" + name, { defaultValue: t("work_progress.action_unavailable") })}
                </Text>
              </Button>
            );
          })}
      {opened && (
        <>
          {action === "rerun" && <Text>{t("work_progress.action_fresh_warning")}</Text>}
          {required.length ? (
            required.map((field) => (
              <View key={field} className="gap-1">
                <Text>{field}</Text>
                <AutosizeTextArea
                  maxLength={800}
                  editable={!submit.isPending}
                  accessibilityLabel={field}
                  value={fields[field] ?? ""}
                  onChangeText={(value) => setFields((previous) => ({ ...previous, [field]: value }))}
                />
              </View>
            ))
          ) : (
            <>
              <Text>
                {t(
                  action === "review"
                    ? "work_progress.action_review_notes"
                    : valid
                      ? "work_progress.action_optional_notes"
                      : "work_progress.action_information",
                )}
              </Text>
              <AutosizeTextArea
                maxLength={8000}
                editable={!submit.isPending}
                value={text}
                onChangeText={setText}
              />
            </>
          )}
          {action === "review" ? (
            <>
              <Button disabled={submit.isPending || changed} onPress={() => submit.mutate("accept")}>
                <Text>{t("work_progress.action_accept")}</Text>
              </Button>
              <Button
                variant="outline"
                disabled={submit.isPending || changed || !text.trim()}
                onPress={() => submit.mutate("changes")}
              >
                <Text>{t("work_progress.action_changes")}</Text>
              </Button>
            </>
          ) : (
            <Button disabled={submit.isPending || changed || !valid} onPress={() => submit.mutate(undefined)}>
              <Text>{t("work_progress.action_submit")}</Text>
            </Button>
          )}
          <Button
            variant="outline"
            disabled={submit.isPending}
            onPress={() => {
              setOpened(undefined);
              submit.reset();
            }}
          >
            <Text>{t("work_progress.action_cancel")}</Text>
          </Button>
        </>
      )}
      {submit.isSuccess && (
        <Text accessibilityLiveRegion="polite">{t("work_progress.action_" + submit.data)}</Text>
      )}
      {submit.isError && (
        <Text accessibilityRole="alert" className="text-destructive">
          {t(
            submit.error instanceof ApiError && submit.error.status === 409
              ? "work_progress.action_changed"
              : "work_progress.action_failed",
          )}
        </Text>
      )}
    </View>
  );
}
