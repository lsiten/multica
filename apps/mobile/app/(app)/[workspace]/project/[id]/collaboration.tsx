import { useEffect, useRef, useState } from "react";
import { Pressable, RefreshControl, ScrollView, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import {
  COLLABORATION_ACTIVITIES,
  COLLABORATION_RUN_STATUSES,
  collaborationDateBoundary,
  type ProjectCollaborationFilters,
} from "@multica/core/collaboration/filters";
import type { ProjectCollaborationEvidence } from "@multica/core/types";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { TextField } from "@/components/ui/text-field";
import { Switch } from "@/components/ui/switch";
import { api } from "@/data/api";
import { agentListOptions } from "@/data/queries/agents";
import { squadListOptions } from "@/data/queries/squads";
import { useWorkspaceAccess } from "@/data/queries/workspace-access";
import { shareArtifact } from "@/data/share-artifact";
import { useT } from "@/lib/i18n";

type Selection = { edge_id?: string; node_agent_id?: string; title: string };
type Cursor = { cursor?: string; snapshot_at?: string };
const relations = ["delegated", "retry", "rerun", "derived_from", "parent_child", "root"];

export default function CollaborationScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { ws, slug, userId } = useWorkspaceAccess();
  return ws && slug && id ? (
    <Collaboration key={JSON.stringify([ws, id, userId])} ws={ws} slug={slug} id={id} />
  ) : null;
}

function Collaboration({ ws, slug, id }: { ws: string; slug: string; id: string }) {
  const { t } = useT("projects");
  const [filters, setFilters] = useState<ProjectCollaborationFilters>({ activity: "active" });
  const [editing, setEditing] = useState(false);
  const [all, setAll] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [selection, setSelection] = useState<Selection | null>(null);
  const graph = useQuery({
    queryKey: ["project-graph", ws, id, "relations", filters],
    queryFn: ({ signal }) => api.projectGraph(ws, id, filters, signal),
    refetchInterval: 15_000,
  });
  const data = graph.data;
  const selected = data?.edges.find((edge) => edge.id === selection?.edge_id);
  const edges = data?.edges ?? [];
  const shown = expanded ? edges : edges.slice(0, 20);
  const linked = new Set(shown.flatMap((edge) => [edge.from, edge.to]));
  const nodes = (data?.nodes ?? []).filter((node) => node.type === "agent" && (all || linked.has(node.id)));
  const names = new Map(data?.nodes.map((node) => [node.id, node.label]));
  const apply = (input: ProjectCollaborationFilters) => {
    setFilters(input);
    setSelection(null);
    setEditing(false);
    setExpanded(false);
  };
  if (selection)
    return (
      <Evidence
        key={JSON.stringify(selection)}
        ws={ws}
        slug={slug}
        id={id}
        filters={filters}
        selection={selection}
        onClose={() => setSelection(null)}
        missing={!!selection.edge_id && !selected && !!data}
      />
    );
  return (
    <ScrollView
      className="flex-1 bg-background"
      contentContainerClassName="gap-3 p-4 pb-12"
      keyboardShouldPersistTaps="handled"
      refreshControl={
        <RefreshControl refreshing={graph.isRefetching} onRefresh={() => void graph.refetch()} />
      }
    >
      <View className="flex-row flex-wrap gap-2">
        {COLLABORATION_ACTIVITIES.map((key) => (
          <Button
            key={key}
            size="sm"
            variant={filters.activity === key ? "default" : "outline"}
            onPress={() => apply({ ...filters, activity: key })}
          >
            <Text>{t("graph.activity_" + key)}</Text>
          </Button>
        ))}
      </View>
      <View className="flex-row gap-2">
        <Button variant="outline" className="flex-1" onPress={() => setEditing(!editing)}>
          <Text>{t("graph.filters")}</Text>
        </Button>
        <Button
          variant="outline"
          className="flex-1"
          onPress={() => setSelection({ title: t("graph.evidence_title") })}
        >
          <Text>{t("graph.view_list")}</Text>
        </Button>
      </View>
      {editing && <Filters ws={ws} filters={filters} onApply={apply} />}
      {graph.isError && (
        <Button variant="outline" onPress={() => void graph.refetch()}>
          <Text>{t("graph.retry")}</Text>
        </Button>
      )}
      {graph.isPending && <Text>{t("collaboration:loading")}</Text>}
      {data && (
        <>
          <Text className="font-medium">
            {t("graph.graph_summary", {
              agents: data.summary.agent_count,
              active: data.summary.active_count,
              total: data.summary.task_count,
            })}
          </Text>
          {data.summary.coverage === "partial" && (
            <Text className="text-muted-foreground">{t("graph.coverage_partial")}</Text>
          )}
          {(data.truncated || data.has_more) && (
            <Text className="text-muted-foreground">{t("graph.truncated")}</Text>
          )}
          <View className="min-h-12 flex-row items-center gap-3">
            <Text className="flex-1">{t("graph.show_independent")}</Text>
            <Switch accessibilityLabel={t("graph.show_independent")} checked={all} onCheckedChange={setAll} />
          </View>
          <View className="flex-row flex-wrap gap-2">
            {nodes.map((node) => (
              <Button
                key={node.id}
                size="sm"
                variant="secondary"
                className="max-w-full"
                onPress={() =>
                  setSelection({ node_agent_id: node.id.replace(/^agent:/, ""), title: node.label })
                }
              >
                <Text numberOfLines={1}>{node.label}</Text>
              </Button>
            ))}
          </View>
          <Text className="font-semibold">{t("graph.accessible_relations")}</Text>
          {!shown.length && <Text className="text-muted-foreground">{t("graph.no_relations")}</Text>}
          {shown.map((edge) => {
            const title = (names.get(edge.from) ?? edge.from) + " → " + (names.get(edge.to) ?? edge.to);
            return (
              <Pressable
                key={edge.id}
                accessibilityRole="button"
                className="min-h-14 gap-1 border-b border-border py-2 active:opacity-60"
                onPress={() => setSelection({ title, edge_id: edge.id })}
              >
                <Text>{title}</Text>
                <Text className="text-sm text-muted-foreground">
                  {t("graph.relation_counts", {
                    relation: t("graph." + edge.type, { defaultValue: edge.type }),
                    active: edge.active_count,
                    total: edge.count,
                  })}
                </Text>
                <Text className="text-sm text-muted-foreground">
                  {t("graph.evidence_count", { count: edge.evidence_count })}
                </Text>
              </Pressable>
            );
          })}
          {edges.length > 20 && (
            <Button variant="outline" onPress={() => setExpanded(!expanded)}>
              <Text>
                {expanded
                  ? t("graph.collapse_relations")
                  : t("graph.expand_relations", { count: edges.length - 20 })}
              </Text>
            </Button>
          )}
        </>
      )}
    </ScrollView>
  );
}

function Filters({
  ws,
  filters,
  onApply,
}: {
  ws: string;
  filters: ProjectCollaborationFilters;
  onApply: (value: ProjectCollaborationFilters) => void;
}) {
  const { t } = useT("projects");
  const [draft, setDraft] = useState(filters);
  const [fromDate, setFrom] = useState(() => localDate(filters.from));
  const [toDate, setTo] = useState(() => localDate(filters.to));
  const agents = useQuery(agentListOptions(ws));
  const squads = useQuery(squadListOptions(ws));
  const from = collaborationDateBoundary(fromDate, false);
  const to = collaborationDateBoundary(toDate, true);
  const invalid = !!((fromDate && !from) || (toDate && !to) || (from && to && from > to));
  const choices = (
    field: "agent_id" | "squad_id" | "relation_type" | "status",
    title: string,
    list: { id: string; name: string }[],
  ) => (
    <View className="gap-2">
      <Text className="font-medium">{title}</Text>
      <ScrollView horizontal keyboardShouldPersistTaps="handled" contentContainerClassName="gap-2">
        {list.map((item) => (
          <Button
            key={item.id}
            variant={draft[field] === item.id ? "default" : "outline"}
            size="sm"
            onPress={() => setDraft({ ...draft, [field]: draft[field] === item.id ? undefined : item.id })}
          >
            <Text>{item.name}</Text>
          </Button>
        ))}
      </ScrollView>
    </View>
  );
  return (
    <View className="gap-3 border-b border-border py-2">
      <TextField
        placeholder={t("graph.task_filter_hint")}
        accessibilityLabel={t("graph.task_filter")}
        value={draft.task_query ?? ""}
        onChangeText={(task_query) => setDraft({ ...draft, task_query })}
      />
      {choices(
        "status",
        t("graph.status_filter"),
        COLLABORATION_RUN_STATUSES.map((id) => ({ id, name: t("graph.run_statuses." + id) })),
      )}
      {choices(
        "relation_type",
        t("graph.relation_filter"),
        relations.map((id) => ({ id, name: t("graph." + id) })),
      )}
      {choices("agent_id", t("graph.agent_filter"), agents.data ?? [])}
      {choices("squad_id", t("graph.squad_filter"), squads.data ?? [])}
      {(agents.isError || squads.isError) && (
        <Button
          variant="outline"
          onPress={() => {
            void agents.refetch();
            void squads.refetch();
          }}
        >
          <Text>{t("graph.retry")}</Text>
        </Button>
      )}
      <View className="flex-row gap-3">
        <View className="flex-1 gap-2">
          <Text>{t("graph.from_date")}</Text>
          <TextField
            accessibilityLabel={t("graph.from_date")}
            value={fromDate}
            onChangeText={setFrom}
            placeholder={t("graph.date_format")}
          />
        </View>
        <View className="flex-1 gap-2">
          <Text>{t("graph.to_date")}</Text>
          <TextField
            accessibilityLabel={t("graph.to_date")}
            value={toDate}
            onChangeText={setTo}
            placeholder={t("graph.date_format")}
          />
        </View>
      </View>
      {invalid && (
        <Text accessibilityRole="alert" className="text-destructive">
          {t("graph.date_error")}
        </Text>
      )}
      <Button disabled={invalid} onPress={() => onApply({ ...draft, from, to })}>
        <Text>{t("common:actions.confirm")}</Text>
      </Button>
      <Button variant="outline" onPress={() => onApply({ activity: "active" })}>
        <Text>{t("graph.reset_filters")}</Text>
      </Button>
    </View>
  );
}

function localDate(value?: string) {
  if (!value) return "";
  const date = new Date(value);
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
}

function Evidence({
  ws,
  slug,
  id,
  selection,
  filters,
  onClose,
  missing,
}: {
  ws: string;
  slug: string;
  id: string;
  selection: Selection;
  filters: ProjectCollaborationFilters;
  onClose: () => void;
  missing: boolean;
}) {
  const { t } = useT("projects");
  const [sort, setSort] = useState<"newest" | "oldest">("newest");
  const { edge_id, node_agent_id } = selection;
  const query = useInfiniteQuery({
    queryKey: ["project-graph", ws, id, "evidence", filters, edge_id, node_agent_id, sort],
    initialPageParam: {} as Cursor,
    queryFn: ({ signal, pageParam }) =>
      api.projectEvidence(ws, id, { ...filters, edge_id, node_agent_id, sort, ...pageParam }, signal),
    getNextPageParam: (page): Cursor | undefined =>
      page.has_more && page.next_cursor ? { cursor: page.next_cursor, snapshot_at: page.as_of } : undefined,
    staleTime: 15_000,
    refetchInterval: 15_000,
  });
  const rows = Array.from(
    new Map(
      (query.data?.pages ?? []).flatMap((page) => page.evidence.map((item) => [item.task_id, item] as const)),
    ).values(),
  );
  return (
    <ScrollView
      className="flex-1 bg-background"
      contentContainerClassName="gap-3 p-4 pb-12"
      refreshControl={
        <RefreshControl refreshing={query.isRefetching} onRefresh={() => void query.refetch()} />
      }
    >
      <Button variant="outline" onPress={onClose}>
        <Text>{t("graph.view_graph")}</Text>
      </Button>
      <Text className="text-lg font-semibold">{selection.title}</Text>
      {missing && <Text className="text-muted-foreground">{t("graph.source_missing")}</Text>}
      <Button variant="outline" onPress={() => setSort(sort === "newest" ? "oldest" : "newest")}>
        <Text>
          {t("graph.sort")} · {t("graph." + sort)}
        </Text>
      </Button>
      {query.isPending && <Text>{t("collaboration:loading")}</Text>}
      {query.isError && (
        <Button onPress={() => void query.refetch()}>
          <Text>{t("graph.retry")}</Text>
        </Button>
      )}
      {query.data && <Text>{t("graph.evidence_count", { count: query.data.pages[0]?.total ?? 0 })}</Text>}
      {query.data?.pages.some((page) => page.truncated) && <Text>{t("graph.truncated")}</Text>}
      {rows.map((item) => (
        <Run key={item.task_id} ws={ws} slug={slug} item={item} />
      ))}
      {query.hasNextPage && (
        <Button
          variant="outline"
          disabled={query.isFetchingNextPage}
          onPress={() => void query.fetchNextPage()}
        >
          <Text>{t("graph.load_more")}</Text>
        </Button>
      )}
    </ScrollView>
  );
}

function Run({ ws, slug, item }: { ws: string; slug: string; item: ProjectCollaborationEvidence }) {
  const { t } = useT("projects");
  const request = useRef<AbortController | null>(null);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => () => request.current?.abort(), []);
  const share = async (file: { id: string; filename: string }) => {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setPending(true);
    setFailed(false);
    try {
      await shareArtifact(ws, file, controller.signal);
    } catch {
      if (!controller.signal.aborted) setFailed(true);
    } finally {
      request.current = null;
      setPending(false);
    }
  };
  return (
    <View className="gap-2 border-b border-border py-3">
      {!!item.issue_title && (
        <Text className="font-medium">
          {item.issue_key} · {item.issue_title}
        </Text>
      )}
      <Text>
        {item.source_agent_name && item.source_agent_name + " → "}
        {item.agent_name || item.agent_id}
      </Text>
      <Text className="text-sm text-muted-foreground">
        {t("graph." + item.relation_type, { defaultValue: item.relation_type })} ·{" "}
        {t("graph.run_statuses." + item.status, { defaultValue: item.status })} ·{" "}
        {new Date(item.created_at).toLocaleString()}
      </Text>
      {!!item.source_task_id && (
        <Text selectable className="text-sm text-muted-foreground">
          {t("graph.source_task", { id: item.source_task_id })}
        </Text>
      )}
      {item.events?.map((event) => (
        <Text key={event.id} className="text-sm">
          {t("graph.events." + event.event_type, { defaultValue: event.event_type })} ·{" "}
          {new Date(event.created_at).toLocaleString()}
        </Text>
      ))}
      {item.artifacts?.map((file) => (
        <Button key={file.id} variant="outline" disabled={pending} onPress={() => void share(file)}>
          <Text numberOfLines={1}>{file.filename}</Text>
        </Button>
      ))}
      {failed && <Text className="text-destructive">{t("graph.download_failed")}</Text>}
      {item.issue_id && (
        <Button variant="secondary" onPress={() => router.push(`/${slug}/issue/${item.issue_id}`)}>
          <Text>{t("graph.open_task")}</Text>
        </Button>
      )}
      {item.source_issue_id && item.source_issue_id !== item.issue_id && (
        <Button variant="outline" onPress={() => router.push(`/${slug}/issue/${item.source_issue_id}`)}>
          <Text>{t("graph.open_source_run")}</Text>
        </Button>
      )}
    </View>
  );
}
