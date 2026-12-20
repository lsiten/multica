import { useState } from "react";
import { Pressable, RefreshControl, ScrollView, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { useQuery } from "@tanstack/react-query";
import { canAssignAgentToIssue } from "@multica/core/permissions/rules";
import { runtimeDisplayLabel } from "@multica/core/runtimes/display";
import { ActorAvatar } from "@/components/ui/actor-avatar";
import { Text } from "@/components/ui/text";
import { Button } from "@/components/ui/button";
import { TextField } from "@/components/ui/text-field";
import { agentListOptions } from "@/data/queries/agents";
import { runtimeListOptions } from "@/data/queries/runtimes";
import { useWorkspaceAccess } from "@/data/queries/workspace-access";
import { useT } from "@/lib/i18n";
import { isAgentRuntimeBound } from "@/lib/is-agent-runtime-bound";

export default function AgentsPage() {
  const { t } = useT("collaboration");
  const { projectId, runtimeId } = useLocalSearchParams<{ projectId?: string; runtimeId?: string }>();
  const { slug, ws, role, userId, member } = useWorkspaceAccess();
  const agents = useQuery({ ...agentListOptions(ws), enabled: member });
  const hosts = useQuery({ ...runtimeListOptions(ws), enabled: member });
  const [search, setSearch] = useState("");
  const list = (agents.data ?? []).filter((agent) => !agent.archived_at && (!runtimeId || agent.runtime_id === runtimeId) &&
    (!projectId || canAssignAgentToIssue(agent, { userId, role }).allowed) &&
    agent.name.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()));
  return <ScrollView className="flex-1 bg-background" contentContainerClassName="gap-3 p-4 pb-12"
    keyboardShouldPersistTaps="handled" refreshControl={<RefreshControl refreshing={agents.isRefetching} onRefresh={() => void agents.refetch()} />}>
    {!projectId && slug && <Button variant="outline" onPress={() => router.push({
      pathname: "/[workspace]/more/squads", params: { workspace: slug },
    })}><Text>{t("projects:graph.squad_title")}</Text></Button>}
    <TextField value={search} onChangeText={setSearch} accessibilityLabel={t("search")} placeholder={t("search")} />
    {agents.isError ? <Button onPress={() => void agents.refetch()}><Text>{t("retry")}</Text></Button>
      : agents.isLoading ? <Text>{t("loading")}</Text> : !list.length ? <Text>{t("empty")}</Text> : list.map((agent) => {
        const host = hosts.data?.find((item) => item.id === agent.runtime_id);
        const available = isAgentRuntimeBound(agent) && canAssignAgentToIssue(agent, { role, userId }).allowed;
        return <View className="flex-row items-center gap-3 border-b border-border py-3" key={agent.id}>
          <Pressable accessibilityRole="button" className="min-h-12 flex-1 flex-row items-center gap-3 active:opacity-60"
            onPress={() => slug && router.push({ pathname: "/[workspace]/more/agent/[id]", params: { workspace: slug, id: agent.id } })}>
            <ActorAvatar type="agent" id={agent.id} name={agent.name} avatarUrl={agent.avatar_url} showPresence />
            <View className="flex-1 gap-1">
              <Text numberOfLines={2} className="font-semibold">{agent.name}</Text>
              <Text numberOfLines={2} className="text-xs text-muted-foreground">{host ? runtimeDisplayLabel(host) : t("unknown")} {agent.model}</Text>
            </View>
          </Pressable>
          {available && <Button size="sm" variant="outline" onPress={() => slug && router.push({
            pathname: "/[workspace]/chat-context", params: { agentId: agent.id, workspace: slug, projectId: projectId ?? "", restart: "open" },
          })}><Text>{t("chat.start")}</Text></Button>}
        </View>;
      })}
  </ScrollView>;
}
