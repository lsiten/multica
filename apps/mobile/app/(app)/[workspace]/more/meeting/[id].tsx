import { useRef, useState } from "react";
import { Alert, RefreshControl, ScrollView, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { runtimeDisplayLabel } from "@multica/core/runtimes/display";
import { Text } from "@/components/ui/text";
import { Button } from "@/components/ui/button";
import { TextField } from "@/components/ui/text-field";
import { AutosizeTextArea } from "@/components/ui/autosize-textarea";
import { api } from "@/data/api";
import { isMeetingExportConflict } from "@multica/core/meetings/send";
import { deliverMeeting, shareMeeting } from "@/data/meeting-delivery";
import { meetingDetail, meetingKeys, useMeetingChoices } from "@/data/queries/meetings";
import { agentListOptions } from "@/data/queries/agents";
import { chatKeys } from "@/data/queries/chat";
import { useChatScope } from "@/data/queries/chat-scope";
import { projectListOptions } from "@/data/queries/projects";
import { runtimeListOptions } from "@/data/queries/runtimes";
import { useWorkspaceStore } from "@/data/workspace-store";
import {
  meetingDraft,
  meetingEditable,
  meetingPatch,
  type MeetingDraft as Draft,
} from "@multica/core/meetings/edit";
import { useDraftGuard } from "@/lib/use-draft-guard";
import { useLocale, useT } from "@/lib/i18n";

type Action = "save" | "archive" | "delete" | "send" | "share" | "finish" | "cancel";

export default function MeetingDetail() {
  const { t } = useT("collaboration");
  const locale = useLocale();
  const { id } = useLocalSearchParams<{ id: string }>();
  const { ws, choices, slug, pick, set, user } = useMeetingChoices();
  const detail = useQuery(meetingDetail(ws, id));
  const qc = useQueryClient();
  const agents = useQuery(agentListOptions(ws));
  const projects = useQuery(projectListOptions(ws));
  const hosts = useQuery(runtimeListOptions(ws));
  const meeting = detail.data;
  const [draft, setDraft] = useState<Draft>();
  const [version, setVersion] = useState("");
  const [instruction, setInstruction] = useState("");
  const recipient = agents.data?.find((item) => item.id === choices?.recipient && !item.archived_at);
  const [squad, setSquad] = useState<{ agentId: string; meetingId: string; value: string }>();
  const squadId = squad?.agentId === recipient?.id && squad?.meetingId === id ? squad.value : null;
  const scope = useChatScope(recipient?.id, undefined, !!recipient && meeting?.status === "ready", {
    key: JSON.stringify([user, ws, recipient?.id]),
    projectId: meeting?.project_id ?? null,
    squadId,
  });
  const canSend = !!recipient && !scope.blocked && scope.projectId === (meeting?.project_id ?? null);
  const projectId = draft ? (choices?.editProject ?? meeting?.project_id ?? "") : (meeting?.project_id ?? "");
  const project = projects.data?.find((item) => item.id === projectId);
  const runtime = hosts.data?.find((host) => host.id === meeting?.runtime_id);
  const locked = useRef(false);
  const action = useMutation({
    mutationFn: async (kind: Action) => {
      if (!meeting || meeting.workspace_id !== ws) throw new Error("missing_meeting");
      if (kind === "send") {
        if (!recipient || !canSend) throw new Error("missing_recipient");
        return deliverMeeting(
          meeting,
          recipient,
          instruction.trim() || String(t("meeting.instruction")),
          scope.squadId,
        );
      }
      if (kind === "share") await shareMeeting(meeting);
      if (kind === "delete") await api.deleteMeeting(ws, id);
      if (kind === "archive")
        await api.mutateMeeting(ws, { kind, id, data: { archived: !meeting.archived_at } });
      if (kind === "finish" || kind === "cancel") await api.mutateMeeting(ws, { kind, id });
      if (kind === "save" && draft) {
        await api.mutateMeeting(ws, {
          kind: "update",
          id,
          data: meetingPatch(meeting, draft, projectId, version),
        });
      }
    },
    onSettled: (_result, _error, kind) => {
      locked.current = false;
      if (kind === "send") void qc.invalidateQueries({ queryKey: chatKeys.sessions(ws) });
      if (kind !== "share") void qc.invalidateQueries({ queryKey: meetingKeys.all(ws) });
    },
    onError: (_error, kind) =>
      Alert.alert(
        t(isMeetingExportConflict(_error) ? "meeting.changed" : kind === "send" ? "meeting.sendFailed" : kind === "share" ? "meeting.shareFailed" : "saveFailed"),
      ),
  });
  useDraftGuard(!!draft, !!draft && action.isPending, t("meeting.discardEdit"));
  const run = (kind: Action) => {
    if (locked.current || action.isPending) return;
    locked.current = true;
    void action.mutateAsync(kind).then(
      (session) => {
        if (ws !== useWorkspaceStore.getState().currentWorkspaceId) return;
        if (kind === "save") setDraft(undefined);
        if (kind === "delete") router.back();
        if (session && slug)
          router.push({
            pathname: "/[workspace]/(tabs)/chat",
            params: { workspace: slug, session: session.id },
          });
      },
      () => {},
    );
  };
  if (!meeting)
    return (
      <View className="flex-1 justify-center gap-4 bg-background p-4">
        <Text>{t(detail.isPaused ? "common:states.offline" : detail.isPending ? "loading" : "failed")}</Text>
        {detail.isError && (
          <Button onPress={() => void detail.refetch()}>
            <Text>{t("retry")}</Text>
          </Button>
        )}
      </View>
    );
  const fields = meetingDraft(meeting);
  const editing = !!draft;
  const busy = action.isPending;
  const open = meeting.status === "recording" || meeting.status === "paused";
  const editable = meetingEditable(meeting);
  return (
    <ScrollView
      className="flex-1 bg-background"
      keyboardShouldPersistTaps="handled"
      contentContainerClassName="gap-4 p-4 pb-12"
      refreshControl={
        <RefreshControl refreshing={detail.isRefetching} onRefresh={() => void detail.refetch()} />
      }
    >
      <Text className="text-sm text-muted-foreground">
        {new Date(meeting.started_at).toLocaleString(locale)} ·{" "}
        {runtime ? runtimeDisplayLabel(runtime) : meeting.runtime_id ? t("unknown") : t("meeting.device")}
      </Text>
      <Button variant="outline" disabled={!editing || busy} onPress={() => pick("editProject", projectId)}>
        <Text numberOfLines={1}>
          {projectId ? (project?.title ?? t("unknown")) : t("meeting.unassigned")}
        </Text>
      </Button>
      {(Object.keys(fields) as (keyof Draft)[]).map((field) => {
        const label: string = t(`meeting.${field}`);
        const change = (value: string) => setDraft((old) => old && { ...old, [field]: value });
        return (
          <View key={field} className="gap-2">
            <Text accessibilityRole="header" className="font-semibold">
              {label}
            </Text>
            {draft ? (
              field === "heading" || field === "topic" ? (
                <TextField
                  accessibilityLabel={label}
                  value={draft[field]}
                  onChangeText={change}
                  editable={!busy}
                />
              ) : (
                <AutosizeTextArea
                  accessibilityLabel={label}
                  editable={!busy}
                  value={draft[field]}
                  onChangeText={change}
                  placeholder={
                    field === "decisions" || field === "action_items" ? t("meeting.lines") : undefined
                  }
                  minHeight={76}
                  maxHeight={320}
                />
              )
            ) : (
              <Text selectable className="text-sm">
                {fields[field] || t("empty")}
              </Text>
            )}
          </View>
        );
      })}
      {draft ? (
        <>
          {version !== meeting.updated_at && (
            <Text accessibilityRole="alert" className="text-destructive">
              {t("meeting.changed")}
            </Text>
          )}
          <Button
            disabled={busy || !draft.heading.trim() || version !== meeting.updated_at}
            onPress={() => run("save")}
          >
            <Text>{t("save")}</Text>
          </Button>
          <Button variant="outline" disabled={busy} onPress={() => setDraft(undefined)}>
            <Text>{t("cancel")}</Text>
          </Button>
        </>
      ) : (
        <>
          {open && meeting.creator_id === user && (
            <>
              <Button disabled={busy || !meeting.segments?.length} onPress={() => run("finish")}>
                <Text>{t("meeting.finish")}</Text>
              </Button>
              <Button variant="outline" disabled={busy} onPress={() => run("cancel")}>
                <Text>{t("voice.cancel")}</Text>
              </Button>
            </>
          )}
          {meeting.status === "ready" && (
            <>
              <Button variant="outline" disabled={busy} onPress={() => run("share")}>
                <Text>{t("meeting.share")}</Text>
              </Button>
              <Text accessibilityRole="header" className="font-semibold">
                {t("meeting.send")}
              </Text>
              <Button variant="outline" disabled={busy} onPress={() => pick("recipient", recipient?.id)}>
                <Text>{recipient?.name ?? t("chat.agent")}</Text>
              </Button>
              {recipient && scope.availableSquads.length > 0 && (
                <>
                  <Text>{t("chat.squad")}</Text>
                  <ScrollView horizontal contentContainerClassName="gap-2">
                    {scope.availableSquads.map((item) => (
                      <Button
                        key={item.id}
                        size="sm"
                        variant={scope.squadId === item.id ? "default" : "outline"}
                        disabled={busy}
                        onPress={() => setSquad({ agentId: recipient.id, meetingId: id, value: item.id })}
                      >
                        <Text>{item.name}</Text>
                      </Button>
                    ))}
                  </ScrollView>
                </>
              )}
              {recipient && scope.failed && (
                <Button variant="outline" onPress={scope.refresh}>
                  <Text>{t("retry")}</Text>
                </Button>
              )}
              {recipient && scope.loaded && !canSend && (
                <Text className="text-muted-foreground">
                  {t(scope.needsSquad ? "chat.selectSquad" : "chat.noScope")}
                </Text>
              )}
              <AutosizeTextArea
                value={instruction}
                editable={!busy}
                placeholder={t("meeting.instruction")}
                onChangeText={setInstruction}
              />
              <Button disabled={busy || !canSend} onPress={() => run("send")}>
                <Text>{t("meeting.send")}</Text>
              </Button>
            </>
          )}
          {editable && (
            <>
              <Button
                variant="outline"
                disabled={busy}
                onPress={() => {
                  set("editProject", meeting.project_id ?? "");
                  setVersion(meeting.updated_at);
                  setDraft(fields);
                }}
              >
                <Text>{t("edit")}</Text>
              </Button>
              <Button variant="outline" disabled={busy} onPress={() => run("archive")}>
                <Text>{t(meeting.archived_at ? "meeting.unarchive" : "meeting.archive")}</Text>
              </Button>
              <Button
                variant="destructive"
                disabled={busy}
                onPress={() =>
                  Alert.alert(t("meeting.deleteConfirm"), undefined, [
                    { text: t("cancel"), style: "cancel" },
                    { text: t("delete"), style: "destructive", onPress: () => run("delete") },
                  ])
                }
              >
                <Text>{t("delete")}</Text>
              </Button>
            </>
          )}
        </>
      )}
    </ScrollView>
  );
}
