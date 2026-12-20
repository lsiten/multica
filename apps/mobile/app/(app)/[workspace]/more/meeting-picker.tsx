import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { useQuery } from "@tanstack/react-query";
import { canAssignAgentToIssue } from "@multica/core/permissions/rules";
import { Button } from "@/components/ui/button";
import { TextField } from "@/components/ui/text-field";
import { Text } from "@/components/ui/text";
import { useAuthStore } from "@/data/auth-store";
import { useWorkspaceStore } from "@/data/workspace-store";
import { useMeetingPicker, type MeetingChoice } from "@/data/queries/meetings";
import { agentListOptions } from "@/data/queries/agents";
import { memberListOptions } from "@/data/queries/members";
import { projectListOptions } from "@/data/queries/projects";
import { useT } from "@/lib/i18n";

export default function MeetingPicker() {
  const { t } = useT("collaboration");
  const { kind, key, current } = useLocalSearchParams<{
    kind: MeetingChoice;
    key: string;
    current: string;
  }>();
  const ws = useWorkspaceStore((s) => s.currentWorkspaceId);
  const user = useAuthStore((s) => s.user?.id ?? null);
  const projects = useQuery(projectListOptions(ws));
  const agents = useQuery(agentListOptions(ws));
  const members = useQuery(memberListOptions(ws));
  const role = members.data?.find((item) => item.user_id === user)?.role ?? null;
  const [search, setSearch] = useState("");
  const project = kind === "project" || kind === "editProject";
  const query = project ? projects : agents;
  const items = project
    ? (projects.data ?? []).filter((p) => !p.archived_at).map((p) => ({ id: p.id, name: p.title }))
    : (agents.data ?? []).filter(
        (a) =>
          !a.archived_at &&
          (kind !== "recipient" || canAssignAgentToIssue(a, { userId: user, role }).allowed),
      );
  const list = items.filter((item) =>
    item.name.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()),
  );
  if (kind !== "recipient")
    list.unshift({
      id: "",
      name: String(
        t(kind === "project" ? "meeting.allProjects" : project ? "meeting.unassigned" : "meeting.allAgents"),
      ),
    });
  const pick = (id: string) => {
    if (
      !key?.startsWith(JSON.stringify([user, ws]).slice(0, -1) + ",") ||
      !["agent", "project", "recipient", "editProject"].includes(kind)
    )
      return;
    useMeetingPicker.setState(({ selections }) => ({
      selections: { ...selections, [key]: { ...selections[key], [kind]: id } },
    }));
    router.back();
  };
  return (
    <ScrollView
      className="flex-1 bg-background"
      contentContainerClassName="gap-3 px-4 pt-5 pb-8"
      keyboardShouldPersistTaps="handled"
      automaticallyAdjustKeyboardInsets
    >
      <Text accessibilityRole="header" className="text-lg font-semibold">
        {t(project ? "chat.project" : "chat.agent")}
      </Text>
      <TextField
        value={search}
        onChangeText={setSearch}
        placeholder={t("search")}
        accessibilityLabel={t("search")}
      />
      <View>
        {query.isError ? (
          <Button variant="outline" onPress={() => void query.refetch()}>
            <Text>{t("retry")}</Text>
          </Button>
        ) : query.isLoading ? (
          <Text>{t("loading")}</Text>
        ) : !list.length ? (
          <Text>{t("empty")}</Text>
        ) : (
          list.map((entry) => (
            <Pressable
              key={entry.id}
              accessibilityRole="radio"
              accessibilityState={{ checked: current === entry.id }}
              onPress={() => pick(entry.id)}
              className="min-h-12 justify-center border-b border-border py-3 active:bg-secondary"
            >
              <Text className={entry.id === current ? "font-semibold text-brand" : ""}>{entry.name}</Text>
            </Pressable>
          ))
        )}
      </View>
    </ScrollView>
  );
}
