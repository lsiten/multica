import { refetchChatSessionsAfterCommit } from "@multica/core/chat/session-list";
import { useEffect, useState } from "react";
import { ScrollView, View } from "react-native";
import { useLocalSearchParams } from "expo-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  sameScopeBindings,
  type ScopeBindings,
  type ScopeDraft,
} from "@multica/core/projects/coordination";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Text } from "@/components/ui/text";
import { TextField } from "@/components/ui/text-field";
import { api } from "@/data/api";
import { agentListOptions } from "@/data/queries/agents";
import { projectDetailOptions } from "@/data/queries/projects";
import { squadListOptions } from "@/data/queries/squads";
import { useWorkspaceAccess } from "@/data/queries/workspace-access";
import { useT } from "@/lib/i18n";
import { useDraftGuard } from "@/lib/use-draft-guard";

export default function ProjectScope() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { ws, admin, loading, userId } = useWorkspaceAccess();
  const { t } = useT("projects");
  if (loading) return <Text className="p-4">{t("collaboration:loading")}</Text>;
  if (!admin || !ws || !id) return <Text className="p-4">{t("supervision.permission")}</Text>;
  return <Bindings key={JSON.stringify([ws, id, userId])} ws={ws} id={id} />;
}

function Bindings({ ws, id }: { ws: string; id: string }) {
  const { t } = useT("projects");
  const client = useQueryClient();
  const project = useQuery(projectDetailOptions(ws, id));
  const agents = useQuery(agentListOptions(ws));
  const squads = useQuery(squadListOptions(ws));
  const queryKey = ["project-bindings", ws, id];
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => api.projectBindings(ws, id, signal),
    staleTime: 0,
  });
  // An execution-scope update can arrive ahead of the catalog event.
  // Refresh only when the newly received bindings refer to unseen rows.
  const missingAgents =
    agents.data &&
    query.data?.agent_ids.filter((key) => !agents.data?.some((agent) => agent.id === key)).join(",");
  const missingSquads =
    squads.data &&
    query.data?.squad_ids.filter((key) => !squads.data?.some((squad) => squad.id === key)).join(",");
  useEffect(() => {
    if (missingAgents) void client.invalidateQueries({ queryKey: agentListOptions(ws).queryKey });
    if (missingSquads) void client.invalidateQueries({ queryKey: squadListOptions(ws).queryKey });
  }, [client, ws, missingAgents, missingSquads]);
  const [draft, setDraft] = useState<ScopeDraft | null>(null);
  const [search, setSearch] = useState("");
  const save = useMutation({
    mutationFn: (value: ScopeDraft) => api.projectBindings(ws, id, undefined, value),
    onSuccess: async (result) => {
      await client.cancelQueries({ queryKey });
      client.setQueryData(queryKey, result);
      void refetchChatSessionsAfterCommit(client, ["chat-scope", ws]);
      setDraft(null);
    },
    onSettled: () => refetchChatSessionsAfterCommit(client, queryKey),
  });
  useDraftGuard(!!draft, save.isPending, t("detail.scope_unsaved"));
  if (query.isError || agents.isError || squads.isError || project.isError) {
    return (
      <Button
        className="m-4"
        onPress={() => {
          void query.refetch();
          void agents.refetch();
          void squads.refetch();
          void project.refetch();
        }}
      >
        <Text>{t("detail.scope_retry")}</Text>
      </Button>
    );
  }
  if (!query.data || !agents.data || !squads.data || !project.data?.id) {
    return <Text className="p-4">{t("collaboration:loading")}</Text>;
  }
  const saved = query.data;
  const value = draft?.value ?? saved;
  const conflict = draft && !sameScopeBindings(draft.base, saved);
  const lead = project.data.lead_type === "agent" ? project.data.lead_id : null;
  const unavailable = (key: string) => t("collaboration:unknown") + " · " + key.slice(0, 8);
  const agentName = (key: string) => agents.data.find((a) => a.id === key)?.name ?? unavailable(key);
  const squadName = (key: string) => squads.data.find((s) => s.id === key)?.name ?? unavailable(key);
  const labels: Record<string, string> = {
    project_lead: t("detail.execution_scope_lead"),
    squad_binding: t("detail.scope_inherited"),
    explicit: t("detail.execution_scope_explicit"),
    workspace_default: t("detail.scope_workspace"),
  };
  const choices = (field: keyof ScopeBindings, ids: string[], name: (key: string) => string) =>
    Array.from(new Set([...ids, ...value[field]]))
      .filter(
        (key) =>
          (field !== "agent_ids" || key !== lead) &&
          name(key).toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()),
      )
      .map((key) => (
        <View key={field + key} className="min-h-12 flex-row items-center gap-3">
          <Text className="flex-1">{name(key)}</Text>
          <Switch
            accessibilityLabel={name(key)}
            checked={value[field].includes(key)}
            disabled={save.isPending || !!conflict || !!project.data.archived_at}
            onCheckedChange={(checked) => {
              const next = {
                agent_ids: value.agent_ids,
                squad_ids: value.squad_ids,
                [field]: checked ? [...value[field], key] : value[field].filter((item) => item !== key),
              };
              setDraft(sameScopeBindings(next, saved) ? null : { base: draft?.base ?? saved, value: next });
              save.reset();
            }}
          />
        </View>
      ));
  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      className="flex-1 bg-background"
      contentContainerClassName="gap-3 p-4 pb-12"
      keyboardShouldPersistTaps="handled"
    >
      <Text className="text-lg font-semibold">{project.data.title}</Text>
      {lead && (
        <Text>
          {t("detail.execution_scope_lead")} · {agentName(lead)}
        </Text>
      )}
      <TextField
        placeholder={t("detail.scope_search")}
        accessibilityLabel={t("detail.scope_search")}
        value={search}
        onChangeText={setSearch}
      />
      <Text className="font-semibold">{t("graph.agent_filter")}</Text>
      {choices(
        "agent_ids",
        agents.data.filter((a) => !a.archived_at).map((a) => a.id),
        agentName,
      )}
      <Text className="font-semibold">{t("graph.squad_filter")}</Text>
      {choices(
        "squad_ids",
        squads.data.filter((s) => !s.archived_at).map((s) => s.id),
        squadName,
      )}
      {draft && (
        <>
          {(save.isError || conflict) && (
            <Text accessibilityRole="alert" className="text-destructive">
              {conflict ? t("detail.scope_conflict") : t("detail.scope_save_preserved")}
            </Text>
          )}
          <Button
            disabled={save.isPending || !!conflict || !!project.data.archived_at}
            onPress={() => save.mutate(draft)}
          >
            <Text>{t("detail.execution_scope_save")}</Text>
          </Button>
          <Button
            disabled={save.isPending}
            variant="outline"
            onPress={() => {
              setDraft(null);
              save.reset();
            }}
          >
            <Text>{t("detail.execution_scope_cancel")}</Text>
          </Button>
        </>
      )}
      <Text className="font-semibold">
        {t("detail.scope_effective", { count: saved.effective_agent_ids?.length ?? 0 })}
      </Text>
      {draft && <Text className="text-sm text-muted-foreground">{t("detail.scope_effective_saved")}</Text>}
      {saved.sources?.map((source, index) => (
        <Text key={index} className="text-sm">
          {agentName(source.agent_id)} · {labels[source.source] ?? source.source}
          {source.squad_id && " · " + squadName(source.squad_id)}
        </Text>
      ))}
    </ScrollView>
  );
}
