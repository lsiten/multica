import { useEffect, useState } from "react";
import { Alert, View } from "react-native";
import { useQueryClient } from "@tanstack/react-query";
import { router, useNavigation } from "expo-router";
import { usePreventRemove } from "expo-router/react-navigation";
import { useAuthStore } from "@/data/auth-store";
import type { ChatSession } from "@multica/core/types";
import { Text } from "@/components/ui/text";
import { api } from "@/data/api";
import { currentSessionEpoch, sessionEpochChanged } from "@/data/session-epoch";
import { meetingKeys } from "@/data/queries/meetings";
import { useWorkspaceStore } from "@/data/workspace-store";
import { useT } from "@/lib/i18n";
import { usePhoneVoice } from "./use-phone-voice";
import { VoiceControls } from "./voice-controls";

export function MeetingRecorder({
  projectId,
  chat,
  agentRuntimeId,
  disabled,
  onBusy,
}: {
  projectId?: string;
  chat?: ChatSession;
  agentRuntimeId?: string;
  disabled?: boolean;
  onBusy?: (busy: boolean) => void;
}) {
  const { t } = useT("collaboration");
  const qc = useQueryClient();
  const [preview, setPreview] = useState("");
  const voice = usePhoneVoice(
    JSON.stringify(["meeting", chat?.id, chat ? chat.project_id : projectId, chat?.status]),
    chat?.agent_id,
    agentRuntimeId,
    true,
  );
  const navigation = useNavigation();
  const signedIn = useAuthStore((s) => !!s.user);
  const busy = voice.state.phase !== "idle";
  useEffect(() => {
    onBusy?.(busy);
    return () => onBusy?.(false);
  }, [busy, onBusy]);
  const confirmExit = (leave?: () => void) => {
    const canFinish = voice.state.phase === "recording" || voice.state.phase === "paused";
    Alert.alert(t("meeting.leave"), t("meeting.leaveHint"), [
      { text: t("meeting.stay"), style: "cancel" },
      ...(canFinish
        ? [{ text: t("meeting.finish"), onPress: voice.stop }]
        : voice.state.canKeep
          ? [{ text: t("meeting.keep"), onPress: voice.keepPartial }]
          : []),
      {
        text: t("voice.cancel"),
        style: "destructive",
        onPress: () => {
          void voice.cancel().then((confirmed) => { if (confirmed) leave?.(); });
        },
      },
    ]);
  };
  usePreventRemove(signedIn && busy, ({ data }) => {
    if (voice.state.phase !== "transcribing") confirmExit(() => navigation.dispatch(data.action));
  });
  const start = () =>
    voice.start((target) => {
      const ws = target.workspaceId;
      const epoch = currentSessionEpoch();
      const current = () =>
        !sessionEpochChanged(epoch) && useWorkspaceStore.getState().currentWorkspaceId === ws;
      let id = "";
      let sequence = 0;
      let partialMarked = false;
      setPreview("");
      return {
        async begin() {
          const meeting = await api.mutateMeeting(ws, {
            kind: "create",
            data: {
              source_type: chat ? (chat.kind === "group" ? "group" : "chat") : "workspace",
              source_chat_session_id: chat?.id,
              source_agent_id: chat?.agent_id || undefined,
              project_id: chat ? (chat.project_id ?? undefined) : projectId || undefined,
              transcription_source: "runtime",
              runtime_id: target.runtimeId,
              language: target.language,
              timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
            },
          });
          id = meeting.id;
          if (!current()) throw new Error("scope_changed");
          void qc.invalidateQueries({ queryKey: meetingKeys.all(ws) });
        },
        async append(text, clip, signal) {
          if (!current()) throw new Error("scope_changed");
          sequence = Math.max(sequence, clip.sequence + 1);
          await api.appendMeetingSegment(
            ws,
            id,
            {
              text,
              sequence: clip.sequence,
              start_ms: clip.start,
              end_ms: clip.end,
              is_final: true,
            },
            signal,
          );
          if (!signal.aborted) setPreview(text);
        },
        async finish(partial, elapsed, signal) {
          if (!current()) throw new Error("scope_changed");
          if (partial && !partialMarked) {
            await api.appendMeetingSegment(
              ws,
              id,
              {
                text: t("meeting.partial"),
                sequence,
                start_ms: elapsed,
                end_ms: elapsed,
                is_final: true,
              },
              signal,
            );
            partialMarked = true;
          }
          const meeting = await api.mutateMeeting(ws, { kind: "finish", id }, signal);
          void qc.invalidateQueries({ queryKey: meetingKeys.all(ws) });
          if (current() && voice.slug && !signal.aborted)
            router.push({
              pathname: "/[workspace]/more/meeting/[id]",
              params: { workspace: voice.slug, id: meeting.id },
            });
        },
        async cancel() {
          if (id && current()) {
            await api.mutateMeeting(ws, { kind: "cancel", id });
            void qc.invalidateQueries({ queryKey: meetingKeys.all(ws) });
          }
        },
      };
    });
  return (
    <View className="rounded-lg border border-border p-1">
      {chat && <Text className="px-3 pt-2 text-xs text-muted-foreground">{t("meeting.sourceChat")}</Text>}
      <VoiceControls
        voice={voice}
        onStart={start}
        onDiscard={() => confirmExit()}
        meeting
        disabled={disabled}
      />
      {voice.state.phase !== "idle" && !!preview && (
        <Text className="px-3 pb-2 text-sm" numberOfLines={4}>
          {preview}
        </Text>
      )}
    </View>
  );
}
