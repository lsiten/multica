import { useEffect, useState } from "react";
import { Alert, Pressable, ScrollView, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { groupParticipantKey } from "@multica/core/chat/group";
import { canAssignAgentToIssue } from "@multica/core/permissions/rules";
import type { Agent, ChatSession } from "@multica/core/types";
import { ChatScopeFields } from "@/components/chat/chat-scope-fields";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { TextField } from "@/components/ui/text-field";
import { api } from "@/data/api";
import { currentSessionEpoch, sessionEpochChanged } from "@/data/session-epoch";
import { useWorkspaceStore } from "@/data/workspace-store";
import { useWorkspaceAccess } from "@/data/queries/workspace-access";
import { agentListOptions } from "@/data/queries/agents";
import { memberListOptions } from "@/data/queries/members";
import { chatKeys, chatSessionsOptions } from "@/data/queries/chat";
import { useChatScope, useGroupScopeChecks, type ChatScopeChoice } from "@/data/queries/chat-scope";
import { useChatSessionPickerStore } from "@/data/stores/chat-session-picker-store";
import { isAgentRuntimeBound } from "@/lib/is-agent-runtime-bound";
import { useDraftGuard } from "@/lib/use-draft-guard";
import { useT } from "@/lib/i18n";

type Params = {
  workspace: string;
  sessionId?: string;
  agentId?: string;
  projectId?: string;
  squadId?: string;
  restart?: string;
};

export default function ChatSettings() {
  const params = useLocalSearchParams<Params>();
  const { ws, userId, role, slug, loading } = useWorkspaceAccess();
  const { t } = useT("collaboration");
  const sessions = useQuery({ ...chatSessionsOptions(ws), enabled: !!ws && !!params.sessionId });
  const agents = useQuery(agentListOptions(ws));
  if (loading || agents.isLoading || (params.sessionId && sessions.isLoading))
    return <Text className="p-4">{t("loading")}</Text>;
  if (agents.isError || (params.sessionId && sessions.isError))
    return (
      <Button
        variant="outline"
        onPress={() => {
          void agents.refetch();
          if (params.sessionId) void sessions.refetch();
        }}
      >
        <Text>{t("retry")}</Text>
      </Button>
    );
  if (!ws || !userId || !role || !slug || params.workspace !== slug)
    return <Text className="p-4">{t("unknown")}</Text>;
  const available = (agents.data ?? []).filter(
    (agent) =>
      agent.workspace_id === ws &&
      !agent.archived_at &&
      isAgentRuntimeBound(agent) &&
      canAssignAgentToIssue(agent, { userId, role }).allowed,
  );
  const session = sessions.data?.find(
    (item) => item.id === params.sessionId && item.workspace_id === ws && item.creator_id === userId,
  );
  const key = JSON.stringify([userId, ws, params.sessionId]);
  if (!params.sessionId) return <NewGroup key={key} ws={ws} params={params} agents={available} />;
  if (!session) return <Text className="p-4">{t("unknown")}</Text>;
  return <SessionSettings key={key} session={session} agents={available} allAgents={agents.data ?? []} />;
}

function AgentChoices({
  agents,
  selected,
  choose,
  disabled,
  multiple,
}: {
  agents: Agent[];
  selected: string[];
  choose: (id: string) => void;
  disabled: boolean;
  multiple?: boolean;
}) {
  const { t } = useT("collaboration");
  const [filter, setFilter] = useState("");
  const options = agents.filter((agent) =>
    agent.name.toLocaleLowerCase().includes(filter.trim().toLocaleLowerCase()),
  );
  return (
    <>
      {agents.length > 6 && (
        <TextField
          value={filter}
          onChangeText={setFilter}
          placeholder={t("search")}
          accessibilityLabel={t("search")}
        />
      )}
      {!options.length && <Text className="text-sm text-muted-foreground">{t("empty")}</Text>}
      {options.map((agent) => {
        const checked = selected.includes(agent.id);
        return (
          <Pressable
            key={agent.id}
            accessibilityRole={multiple ? "checkbox" : "radio"}
            disabled={disabled}
            accessibilityState={{ checked, disabled }}
            onPress={() => choose(agent.id)}
            className="min-h-12 flex-row items-center justify-between gap-3 border-b border-border py-2 active:bg-secondary"
          >
            <Text className={checked ? "flex-1 font-semibold text-brand" : "flex-1"}>{agent.name}</Text>
            {checked && <Text className="font-semibold text-brand">✓</Text>}
          </Pressable>
        );
      })}
    </>
  );
}

function NewGroup({ ws, params, agents }: { ws: string; params: Params; agents: Agent[] }) {
  const { t } = useT("collaboration");
  const client = useQueryClient();
  const [title, setTitle] = useState("");
  const [lead, setLead] = useState(params.agentId ?? "");
  const [selected, setSelected] = useState<string[]>([]);
  const leadAgent = agents.find((agent) => agent.id === lead);
  const [choice, setChoice] = useState<ChatScopeChoice>();
  const scope = useChatScope(lead, null, !!leadAgent, choice);
  if (params.agentId && lead === params.agentId && !choice && scope.loaded) {
    setChoice({ key: scope.key, projectId: params.projectId || null, squadId: params.squadId || null });
  }
  const membership = agents.filter((agent) => agent.id !== lead);
  const checks = useGroupScopeChecks(selected, scope);
  const valid =
    !!leadAgent &&
    !!selected.length &&
    selected.every((id) => membership.some((agent) => agent.id === id)) &&
    !scope.blocked &&
    !checks.blocked;
  const create = useMutation({
    mutationFn: async () => {
      if (!valid) throw new Error("Incomplete group");
      const epoch = currentSessionEpoch();
      const session = await api.createGroupChat(ws, {
        agent_id: lead,
        project_id: scope.projectId,
        squad_id: scope.squadId,
        title: title.trim() || undefined,
        participants: selected.map((id) => ({ member_type: "agent" as const, member_id: id })),
      });
      if (sessionEpochChanged(epoch) || useWorkspaceStore.getState().currentWorkspaceId !== ws)
        throw new Error("Chat context changed");
      return session;
    },
    onSuccess: (session) => {
      client.setQueryData<ChatSession[]>(chatKeys.sessions(ws), (current) => [
        session,
        ...(current ?? []).filter((item) => item.id !== session.id),
      ]);
    },
    onSettled: () => {
      void client.invalidateQueries({ queryKey: chatKeys.sessions(ws) });
    },
    retry: false,
  });
  useDraftGuard(
    !create.isSuccess && (!!title.trim() || !!selected.length),
    create.isPending,
    t("group.discard"),
  );
  useEffect(() => {
    if (!create.data || useWorkspaceStore.getState().currentWorkspaceId !== ws) return;
    if (params.restart === "open") {
      router.replace({
        pathname: "/[workspace]/(tabs)/chat",
        params: { workspace: params.workspace, session: create.data.id },
      });
    } else {
      useChatSessionPickerStore.getState().requestSelect(create.data.id);
      router.back();
    }
  }, [create.data, params.restart, params.workspace, ws]);
  return (
    <ScrollView
      className="flex-1 bg-background"
      contentContainerClassName="gap-3 p-4 pb-12"
      keyboardShouldPersistTaps="handled"
    >
      <Text accessibilityRole="header" className="text-lg font-semibold">
        {t("group.new")}
      </Text>
      <TextField
        editable={!create.isPending}
        value={title}
        onChangeText={setTitle}
        accessibilityLabel={t("group.name")}
        placeholder={t("group.name")}
      />
      <Text accessibilityRole="header" className="font-semibold">
        {t("group.lead")}
      </Text>
      <AgentChoices
        agents={agents}
        disabled={create.isPending}
        selected={[lead]}
        choose={(id) => {
          if (lead === id) return;
          setLead(id);
          setSelected((values) => values.filter((value) => value !== id));
          setChoice(undefined);
        }}
      />
      {leadAgent && (
        <>
          {scope.failed ? (
            <Button variant="outline" onPress={scope.refresh}>
              <Text>{t("retry")}</Text>
            </Button>
          ) : !scope.loaded ? (
            <Text>{t("loading")}</Text>
          ) : (
            <View pointerEvents={create.isPending ? "none" : "auto"}>
              <ChatScopeFields scope={scope} setChoice={setChoice} />
            </View>
          )}
          <Text accessibilityRole="header" className="font-semibold">
            {t("group.agents")}
          </Text>
          <AgentChoices
            agents={membership}
            multiple
            disabled={create.isPending}
            selected={selected}
            choose={(id) =>
              setSelected((current) =>
                current.includes(id) ? current.filter((item) => item !== id) : [...current, id],
              )
            }
          />
          {selected.some((id) => !membership.some((item) => item.id === id)) && (
            <Button variant="outline" onPress={() => setSelected([])}>
              <Text>{t("chat.clear")}</Text>
            </Button>
          )}
        </>
      )}
      {!scope.blocked && <GroupWarnings checks={checks} agents={agents} />}
      {create.isError && (
        <Text accessibilityRole="alert" className="text-destructive">
          {t("group.unconfirmed")}
        </Text>
      )}
      <Button disabled={!valid || create.isPending || create.isSuccess} onPress={() => create.mutate()}>
        <Text>{t("group.create")}</Text>
      </Button>
    </ScrollView>
  );
}

function GroupWarnings({
  checks,
  agents,
}: {
  checks: ReturnType<typeof useGroupScopeChecks>;
  agents: Agent[];
}) {
  const { t } = useT("collaboration");
  if (checks.failed)
    return (
      <Button variant="outline" onPress={checks.retry}>
        <Text>{t("retry")}</Text>
      </Button>
    );
  if (!checks.unavailable.length) return null;
  const names = agents
    .filter((agent) => checks.unavailable.includes(agent.id))
    .map((agent) => agent.name)
    .join(", ");
  return (
    <Text accessibilityRole="alert" className="text-warning">
      {t(checks.requiresProject ? "group.projectRequired" : "group.outOfScope", { names })}
    </Text>
  );
}

function SessionSettings({
  session,
  agents,
  allAgents,
}: {
  session: ChatSession;
  agents: Agent[];
  allAgents: Agent[];
}) {
  const { t } = useT("collaboration");
  const client = useQueryClient();
  const ws = session.workspace_id;
  const [draft, setDraft] = useState<{ base: string; title: string }>();
  const [selected, setSelected] = useState<string[]>([]);
  const id = session.id;
  const isGroup = session.kind === "group";
  const members = useQuery({ ...memberListOptions(ws), enabled: isGroup });
  const participants = useQuery({
    queryKey: groupParticipantKey(ws, id),
    enabled: isGroup,
    refetchOnMount: "always",
    queryFn: ({ signal }) => api.listChatGroupParticipants(ws, id, signal),
  });
  const refresh = () => {
    void client.invalidateQueries({ queryKey: chatKeys.sessions(ws) });
    if (isGroup) void client.invalidateQueries({ queryKey: groupParticipantKey(ws, id) });
  };
  const update = useMutation({
    mutationFn: (input: Parameters<typeof api.updateChatSession>[2]) => api.updateChatSession(ws, id, input),
    onSuccess: (saved, vars) => {
      if ("title" in vars) setDraft(undefined);
      client.setQueryData<ChatSession[]>(chatKeys.sessions(ws), (rows) =>
        rows?.map((item) => (item.id === saved.id ? saved : item)),
      );
    },
    onSettled: refresh,
    retry: false,
  });
  const joined = new Set(
    (participants.data ?? []).filter((item) => item.member_type === "agent").map((item) => item.member_id),
  );
  const options = agents.filter((agent) => agent.id !== session.agent_id && !joined.has(agent.id));
  const membership = useMutation({
    mutationFn: async (action: { kind: "add"; ids: string[] } | { kind: "remove"; agentId: string }) => {
      if (action.kind === "remove") {
        if (action.agentId === session.agent_id || !joined.has(action.agentId))
          throw new Error("Invalid participant");
        await api.updateChatGroupAgent(ws, id, action.agentId, "remove");
        return [];
      }
      const results = await Promise.allSettled(
        action.ids.map((agentId) => api.updateChatGroupAgent(ws, id, agentId, "add")),
      );
      return action.ids.filter((_, i) => results[i]?.status === "rejected");
    },
    onSuccess: (failed) => setSelected(failed),
    onSettled: refresh,
    retry: false,
  });
  const busy = update.isPending || membership.isPending;
  const dirty = !!draft && draft.title !== session.title;
  const conflict = dirty && draft.base !== session.title;
  const retained = selected.filter((agentId) => options.some((agent) => agent.id === agentId));
  const checks = useGroupScopeChecks(retained, { projectId: session.project_id, squadId: session.squad_id });
  useDraftGuard(dirty || retained.length > 0, busy, t("group.discard"));
  const archived = session.status === "archived";
  const editable = participants.isSuccess && !participants.isFetching && !busy && !archived;
  const lead = allAgents.find((agent) => agent.id === session.agent_id);
  return (
    <ScrollView
      className="flex-1 bg-background"
      contentContainerClassName="gap-3 p-4 pb-12"
      keyboardShouldPersistTaps="handled"
    >
      <Text accessibilityRole="header" className="font-semibold">
        {t("group.name")}
      </Text>
      <TextField
        value={draft?.title ?? session.title}
        editable={!busy}
        accessibilityLabel={t("group.name")}
        onChangeText={(title) => setDraft({ base: draft?.base ?? session.title, title })}
      />
      {dirty && (
        <View className="flex-row gap-2">
          <Button
            size="sm"
            disabled={busy || conflict || !draft.title.trim()}
            onPress={() => update.mutate({ title: draft.title.trim() })}
          >
            <Text>{t("save")}</Text>
          </Button>
          <Button size="sm" variant="outline" disabled={busy} onPress={() => setDraft(undefined)}>
            <Text>{t("cancel")}</Text>
          </Button>
        </View>
      )}
      {conflict && (
        <Text accessibilityRole="alert" className="text-warning">
          {t("group.changed")}
        </Text>
      )}
      <View className="flex-row flex-wrap gap-2">
        <Button
          variant="outline"
          size="sm"
          disabled={busy || dirty}
          onPress={() => update.mutate({ pinned: !session.pinned })}
        >
          <Text>{t(session.pinned ? "group.unpin" : "group.pin")}</Text>
        </Button>
        {!session.is_project_default && (
          <Button
            variant="outline"
            size="sm"
            disabled={busy || dirty || !!retained.length}
            onPress={() =>
              archived
                ? update.mutate({ archived: false })
                : Alert.alert(t("group.archive"), t("group.archiveConfirm"), [
                    { text: t("cancel"), style: "cancel" },
                    { text: t("group.archive"), onPress: () => update.mutate({ archived: true }) },
                  ])
            }
          >
            <Text>{t(archived ? "group.restore" : "group.archive")}</Text>
          </Button>
        )}
      </View>
      {update.isError && (
        <Text accessibilityRole="alert" className="text-destructive">
          {t("saveFailed")}
        </Text>
      )}
      {isGroup && (
        <>
          <Text accessibilityRole="header" className="font-semibold">
            {t("group.members")}
          </Text>
          <Text>
            {lead?.name ?? t("unknown")} · {t("group.lead")}
          </Text>
          {participants.isError ? (
            <Button variant="outline" onPress={refresh}>
              <Text>{t("retry")}</Text>
            </Button>
          ) : participants.isLoading ? (
            <Text>{t("loading")}</Text>
          ) : (
            participants.data?.map((person) => {
              const agent = person.member_type === "agent";
              if (agent && person.member_id === session.agent_id) return null;
              const name = agent
                ? allAgents.find((item) => item.id === person.member_id)?.name
                : person.member_type === "member"
                  ? members.data?.find((item) => item.user_id === person.member_id)?.name
                  : null;
              return (
                <View
                  key={person.member_type + ":" + person.member_id}
                  className="min-h-12 flex-row items-center justify-between gap-3 border-b border-border py-2"
                >
                  <Text className="flex-1">{name || t("unknown")}</Text>
                  {agent && (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={!editable}
                      onPress={() =>
                        Alert.alert(t("group.remove"), name ?? t("unknown"), [
                          { text: t("cancel"), style: "cancel" },
                          {
                            text: t("remove"),
                            style: "destructive",
                            onPress: () => membership.mutate({ kind: "remove", agentId: person.member_id }),
                          },
                        ])
                      }
                    >
                      <Text>{t("remove")}</Text>
                    </Button>
                  )}
                </View>
              );
            })
          )}
          {editable && options.length > 0 && (
            <>
              <Text accessibilityRole="header" className="font-semibold">
                {t("group.agents")}
              </Text>
              <AgentChoices
                agents={options}
                selected={retained}
                multiple
                disabled={busy}
                choose={(agentId) =>
                  setSelected((current) =>
                    current.includes(agentId)
                      ? current.filter((item) => item !== agentId)
                      : [...current, agentId],
                  )
                }
              />
              <GroupWarnings checks={checks} agents={options} />
              <Button
                disabled={!retained.length || busy || checks.blocked}
                onPress={() => membership.mutate({ kind: "add", ids: retained })}
              >
                <Text>{t("group.add")}</Text>
              </Button>
            </>
          )}
          {(membership.isError || (!!membership.data?.length && !!retained.length)) && (
            <Text accessibilityRole="alert" className="text-destructive">
              {t("group.partial")}
            </Text>
          )}
        </>
      )}
    </ScrollView>
  );
}
