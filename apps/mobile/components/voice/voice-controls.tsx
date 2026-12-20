import { useEffect, useRef, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { router } from "expo-router";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { IconButton } from "@/components/ui/icon-button";
import { useT } from "@/lib/i18n";
import { speechEdit } from "@/lib/voice-insert";
import { runtimeDisplayLabel } from "@multica/core/runtimes/display";
import { useVoiceOverrides } from "@/data/queries/voice";
import { usePhoneVoice } from "./use-phone-voice";

type PhoneVoice = ReturnType<typeof usePhoneVoice>;

export function VoiceControls({
  voice,
  onStart,
  onDiscard,
  meeting,
  disabled,
  inline,
}: {
  voice: PhoneVoice;
  onStart: () => void;
  onDiscard?: () => void;
  meeting?: boolean;
  disabled?: boolean;
  inline?: boolean;
}) {
  const { t } = useT("collaboration");
  const { state, route, prefs, scope, slug } = voice;
  const { phase } = state;
  const [choosing, setChoosing] = useState(false);
  const held = useRef<number | null>(null);
  const idle = phase === "idle";
  const label = idle ? route.label : state.label;
  const elapsed = Math.floor(state.elapsed / 1000);
  const start = () => {
    if (!idle || disabled || route.selected.kind !== "runtime") return;
    if (!meeting) held.current = Date.now();
    onStart();
  };
  const release = () => {
    if (held.current === null || meeting) return;
    const duration = Date.now() - held.current;
    held.current = null;
    if (prefs.activation === "hold" || (prefs.activation === "auto" && duration >= 250)) {
      if (phase === "starting") voice.cancel();
      else voice.stop();
    }
  };
  const recording = phase === "recording" || phase === "paused";
  const unavailable = idle && (route.selected.kind !== "runtime" || disabled);
  return (
    <View className="gap-1 px-2 py-1">
      <View className="min-h-11 flex-row items-center gap-2">
        <IconButton
          name={recording ? "stop" : "mic-outline"}
          accessibilityLabel={t(
            recording
              ? meeting
                ? "meeting.finish"
                : "voice.stop"
              : meeting
                ? "meeting.start"
                : "voice.start",
          )}
          disabled={unavailable || phase === "transcribing" || phase === "failed"}
          onPressIn={
            meeting
              ? undefined
              : () => {
                  if (recording) voice.stop();
                  else start();
                }
          }
          onPressOut={meeting ? undefined : release}
          onPress={
            meeting
              ? () => {
                  if (recording) voice.stop();
                  else start();
                }
              : undefined
          }
        />
        <Pressable
          accessibilityRole="button"
          disabled={!idle || !slug}
          onPress={() =>
            inline
              ? setChoosing(!choosing)
              : slug &&
                router.push({
                  pathname: "/[workspace]/voice-target",
                  params: { workspace: slug, scope, ...(meeting ? { meeting: "1" } : {}) },
                })
          }
          className="min-h-11 flex-1 justify-center active:opacity-60"
        >
          <Text numberOfLines={1} className="text-xs text-muted-foreground">
            {idle
              ? t(meeting ? "meeting.start" : "voice.destination")
              : phase === "starting"
                ? t("loading")
                : phase === "transcribing"
                  ? t("voice.transcribing")
                  : phase === "failed"
                    ? t("voice.destination")
                    : t(phase === "paused" ? "voice.paused" : "voice.recording")}
            {recording
              ? " · " + Math.floor(elapsed / 60) + ":" + String(elapsed % 60).padStart(2, "0")
              : ""}
          </Text>
          <Text numberOfLines={2} className={idle ? "text-sm text-brand" : "text-sm"}>
            {label}
          </Text>
        </Pressable>
        {idle && route.selected.kind === "unavailable" && (
          <IconButton name="refresh" onPress={route.refresh} accessibilityLabel={t("voice.check")} />
        )}
        {recording && (
          <IconButton
            name={phase === "paused" ? "play" : "pause"}
            accessibilityLabel={t(phase === "paused" ? "voice.resume" : "voice.pause")}
            onPress={voice.pause}
          />
        )}
        {!idle && !(meeting && phase === "transcribing") && (
          <IconButton
            name="close"
            accessibilityLabel={t("voice.cancel")}
            onPress={onDiscard ?? voice.cancel}
          />
        )}
      </View>
      {inline && choosing && idle && (
        <ScrollView horizontal keyboardShouldPersistTaps="handled" contentContainerClassName="gap-2">
          {["", ...route.hosts.filter((host) => host.status === "online").map((host) => host.id)].map(
            (id) => {
              const item = route.hosts.find((host) => host.id === id);
              return (
                <Button
                  key={id}
                  variant={(voice.explicit ?? "") === id ? "default" : "outline"}
                  size="sm"
                  onPress={() => {
                    useVoiceOverrides.setState((s) => ({ values: { ...s.values, [scope]: id } }));
                    setChoosing(false);
                  }}
                >
                  <Text>{item ? runtimeDisplayLabel(item) : t("voice.automatic")}</Text>
                </Button>
              );
            },
          )}
        </ScrollView>
      )}
      {state.error && (
        <Text className="text-sm text-destructive" accessibilityRole="alert">
          {t(state.error === "busy" ? "voice.status.busy" : `voice.${state.error}`)}
        </Text>
      )}
      {state.canRetry && (
        <Button variant="secondary" onPress={voice.retry}>
          <Text>{t("retry")}</Text>
        </Button>
      )}
      {state.canKeep && (
        <Button variant="outline" onPress={voice.keepPartial}>
          <Text>{t("meeting.keep")}</Text>
        </Button>
      )}
    </View>
  );
}

export interface DictationContext {
  scope: string;
  agentId?: string;
  agentRuntimeId?: string;
  inline?: boolean;
}

export function ComposerVoice({
  context,
  text,
  change,
  selection,
  moveSelection,
  onBusy,
  disabled,
}: {
  context: DictationContext;
  text: string;
  change: (value: string) => void;
  selection: { current: { start: number; end: number } | undefined };
  moveSelection?: (value: { start: number; end: number }) => void;
  onBusy: (value: boolean) => void;
  disabled: boolean;
}) {
  const { t } = useT("collaboration");
  const voice = usePhoneVoice(context.scope, context.agentId, context.agentRuntimeId);
  const [undo, setUndo] = useState<{
    before: string;
    after: string;
    range?: { start: number; end: number };
  }>();
  const current = useRef({ text, change });
  useEffect(() => {
    current.current = { text, change };
  }, [text, change]);
  const busy = voice.state.phase !== "idle";
  useEffect(() => {
    onBusy(busy);
    return () => onBusy(false);
  }, [busy, onBusy]);
  if (undo && undo.after !== text) setUndo(undefined);
  const start = () =>
    voice.start(() => ({
      async append(transcript) {
        const { text: before, change: insert } = current.current;
        const range = selection.current;
        const edit = speechEdit(before, range, transcript, voice.prefs);
        if (!edit || before === edit.text) throw new Error("no_speech");
        insert(edit.text);
        moveSelection?.({ start: edit.caret, end: edit.caret });
        setUndo({ before, after: edit.text, range });
      },
    }));
  return (
    <View>
      <VoiceControls voice={voice} onStart={start} disabled={disabled} inline={context.inline} />
      {!busy && undo && undo.after === text && (
        <Button
          size="sm"
          variant="ghost"
          onPress={() => {
            change(undo.before);
            if (undo.range) moveSelection?.(undo.range);
            setUndo(undefined);
          }}
        >
          <Text>{t("voice.undo")}</Text>
        </Button>
      )}
    </View>
  );
}
