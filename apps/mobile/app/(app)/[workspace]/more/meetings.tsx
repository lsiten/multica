import { useEffect, useState } from "react";
import { Pressable, RefreshControl, ScrollView, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { useQuery } from "@tanstack/react-query";
import { runtimeDisplayLabel } from "@multica/core/runtimes/display";
import { Text } from "@/components/ui/text";
import { TextField } from "@/components/ui/text-field";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { MeetingRecorder } from "@/components/voice/meeting-recorder";
import { chatSessionsOptions } from "@/data/queries/chat";
import { agentListOptions } from "@/data/queries/agents";
import { projectListOptions } from "@/data/queries/projects";
import { runtimeListOptions } from "@/data/queries/runtimes";
import { meetingList, useMeetingChoices } from "@/data/queries/meetings";
import { useLocale, useT } from "@/lib/i18n";

export default function MeetingsPage() {
  const { t } = useT("collaboration");
  const locale = useLocale();
  const params = useLocalSearchParams<{ projectId?: string; sessionId?: string }>();
  const { ws, slug, choices, pick } = useMeetingChoices();
  const [recording, setRecording] = useState(false);
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
  const [archived, setArchived] = useState(false);
  useEffect(() => {
    const timeout = setTimeout(() => setSearch(query.trim()), 250);
    return () => clearTimeout(timeout);
  }, [query]);
  const sessions = useQuery({ ...chatSessionsOptions(ws), enabled: !!params.sessionId && !!ws });
  const chat = params.sessionId
    ? sessions.data?.find((s) => s.id === params.sessionId && s.workspace_id === ws)
    : undefined;
  const project = choices?.project ?? params.projectId ?? chat?.project_id ?? "";
  const agent = choices?.agent ?? chat?.agent_id ?? "";
  const agents = useQuery(agentListOptions(ws));
  const projects = useQuery(projectListOptions(ws));
  const runtimes = useQuery(runtimeListOptions(ws));
  const meetings = useQuery(meetingList(ws, { search, archived, projectId: project, agentId: agent }));
  const projectName = (id: string) =>
    projects.data?.find((p) => p.id === id)?.title ?? String(t("unknown"));
  const agentName = agents.data?.find((a) => a.id === agent)?.name;
  return (
    <ScrollView
      className="flex-1 bg-background"
      contentContainerClassName="gap-3 p-4 pb-12"
      keyboardShouldPersistTaps="handled"
      refreshControl={
        <RefreshControl refreshing={meetings.isRefetching} onRefresh={() => void meetings.refetch()} />
      }
    >
      <MeetingRecorder
        onBusy={setRecording}
        projectId={project}
        chat={chat}
        disabled={!!params.sessionId && (!chat || chat.status === "archived" || agents.isPending)}
        agentRuntimeId={agents.data?.find((a) => a.id === chat?.agent_id)?.runtime_id ?? undefined}
      />
      {params.sessionId && !chat && (
        <Text className="text-sm text-muted-foreground">
          {t(sessions.isPending ? "loading" : "chat.invalid")}
        </Text>
      )}
      <TextField
        placeholder={t("search")}
        accessibilityLabel={t("search")}
        editable={!recording}
        value={query}
        onChangeText={setQuery}
        maxLength={200}
      />
      <View className="flex-row gap-2">
        <Button
          variant="outline"
          className="flex-1"
          disabled={recording}
          onPress={() => pick("project", project)}
          accessibilityLabel={t("meeting.filterProject")}
        >
          <Text numberOfLines={1}>{project ? projectName(project) : t("meeting.allProjects")}</Text>
        </Button>
        <Button
          variant="outline"
          className="flex-1"
          disabled={recording}
          onPress={() => pick("agent", agent)}
          accessibilityLabel={t("meeting.filterAgent")}
        >
          <Text numberOfLines={1}>{agent ? (agentName ?? t("unknown")) : t("meeting.allAgents")}</Text>
        </Button>
      </View>
      <View className="min-h-11 flex-row items-center justify-between gap-3">
        <Text>{t("meeting.archived")}</Text>
        <Switch
          disabled={recording}
          checked={archived}
          onCheckedChange={setArchived}
          accessibilityLabel={t("meeting.archived")}
        />
      </View>
      {meetings.isPaused ? (
        <Text>{t("common:states.offline")}</Text>
      ) : meetings.isError ? (
        <Button variant="outline" onPress={() => void meetings.refetch()}>
          <Text>{t("retry")}</Text>
        </Button>
      ) : meetings.isLoading ? (
        <Text>{t("loading")}</Text>
      ) : !meetings.data?.length ? (
        <Text className="py-8 text-center text-muted-foreground">{t("meeting.empty")}</Text>
      ) : (
        meetings.data.map((meeting) => {
          const runtime = runtimes.data?.find((host) => host.id === meeting.runtime_id);
          const status =
            meeting.status === "recording"
              ? "statusRecording"
              : meeting.status === "paused"
                ? "paused"
                : meeting.status === "finalizing"
                  ? "organizing"
                  : meeting.status;
          return (
            <Pressable
              key={meeting.id}
              disabled={recording}
              accessibilityRole="button"
              className="gap-1 border-t border-border py-3 active:bg-secondary"
              onPress={() =>
                slug &&
                router.push({
                  pathname: "/[workspace]/more/meeting/[id]",
                  params: { workspace: slug, id: meeting.id },
                })
              }
            >
              <Text className="font-semibold" numberOfLines={2}>
                {meeting.title || t("meeting.details")}
              </Text>
              <Text className="text-xs text-muted-foreground">
                {new Date(meeting.started_at).toLocaleString(locale)} ·{" "}
                {t(status === "paused" ? "voice.paused" : `meeting.${status}`)}
              </Text>
              <Text className="text-xs text-muted-foreground" numberOfLines={2}>
                {meeting.project_id ? projectName(meeting.project_id) : t("meeting.unassigned")} ·{" "}
                {runtime
                  ? runtimeDisplayLabel(runtime)
                  : meeting.runtime_id
                    ? t("unknown")
                    : t("meeting.device")}
              </Text>
              {!!meeting.summary && (
                <Text className="mt-1 text-sm" numberOfLines={3}>
                  {meeting.summary}
                </Text>
              )}
            </Pressable>
          );
        })
      )}
    </ScrollView>
  );
}
