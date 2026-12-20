import { useEffect, useRef, useState } from "react";
import { AppState } from "react-native";
import { useIsFocused } from "expo-router";
import { File } from "expo-file-system";
import {
  RecordingPresets,
  requestRecordingPermissionsAsync,
  setAudioModeAsync,
  useAudioRecorder,
  type AudioRecorder,
} from "expo-audio";
import { MAX_REMOTE_AUDIO_BYTES } from "@multica/core/voice/contracts";
import { normalizeVoiceTranscript } from "@multica/core/chat/transcript-locale";
import { api, ApiError } from "@/data/api";
import { useWorkspaceStore } from "@/data/workspace-store";
import { useAuthStore } from "@/data/auth-store";
import { currentSessionEpoch, sessionEpochChanged, subscribeSessionEpoch } from "@/data/session-epoch";
import { useVoiceDestination, useVoiceOverrides, useVoicePreferences } from "@/data/queries/voice";
import { useLocale } from "@/lib/i18n";
import { initialVoice, VoiceSession, type VoiceSink, type VoiceCapture } from "@/lib/voice-session";

const options = {
  ...RecordingPresets.HIGH_QUALITY,
  sampleRate: 24000,
  bitRate: 48000,
  numberOfChannels: 1,
};

function nativeCapture(recorder: AudioRecorder): VoiceCapture {
  let uri: string | null = null;
  let prepared = false;
  let opened = false;
  const pending = new Set<string>();
  const remove = (path: string) => {
    const file = new File(path);
    if (file.exists) file.delete();
    pending.delete(path);
  };
  const take = async (discard: boolean) => {
    const path = uri;
    if (!prepared || !path) return "";
    prepared = false;
    uri = null;
    try {
      await recorder.stop();
      if (discard) return "";
      const file = new File(path);
      if (!file.size || file.size > MAX_REMOTE_AUDIO_BYTES)
        throw new Error(file.size ? "tooLarge" : "recordError");
      return await file.base64();
    } finally {
      remove(path);
    }
  };
  return {
    async open() {
      const permission = await requestRecordingPermissionsAsync();
      if (!permission.granted) throw new Error("permission");
      await setAudioModeAsync({
        allowsRecording: true,
        playsInSilentMode: true,
        allowsBackgroundRecording: false,
      });
      opened = true;
    },
    async prepare() {
      await recorder.prepareToRecordAsync(options);
      uri = recorder.uri;
      if (!uri) {
        await recorder.stop().catch(() => {});
        throw new Error("recordError");
      }
      pending.add(uri);
      prepared = true;
    },
    record: () => recorder.record(),
    pause: () => recorder.pause(),
    duration: () => Math.max(0, Math.round(recorder.getStatus().durationMillis)),
    take,
    async close() {
      await take(true).catch(() => {});
      for (const path of pending) {
        try {
          remove(path);
        } catch {
          /* A released recorder can have already removed its cache file. */
        }
      }
      if (opened) await setAudioModeAsync({ allowsRecording: false });
    },
  };
}

export type CaptureTarget = Parameters<typeof api.transcribeVoice>[0];
export function usePhoneVoice(context: string, agentId?: string, agentRuntimeId?: string, meeting = false) {
  const session = useRef<VoiceSession | null>(null);
  const [state, setState] = useState(initialVoice);
  const { key, prefs } = useVoicePreferences();
  const scope = key + "/" + context;
  const override = useVoiceOverrides((s) => s.values[scope]);
  const explicit = meeting ? (override ?? prefs.meetingRuntime) : override;
  const focused = useIsFocused();
  const route = useVoiceDestination({
    explicit,
    agentRuntimeId,
    enabled: focused && (meeting || prefs.enabled),
  });
  const locale = useLocale();
  const recorder = useAudioRecorder(options, (event) => {
    if (event.hasError || event.mediaServicesDidReset) session.current?.interrupt();
  });
  const slug = useWorkspaceStore((s) => s.currentWorkspaceSlug);
  const cancel = async () => (await session.current?.cancel()) ?? true;
  const lifetime = meeting ? key : JSON.stringify([scope, agentId, agentRuntimeId]);
  const source = JSON.stringify([scope, agentId]);
  const lastSource = useRef(source);
  useEffect(() => {
    // Credentials changing must abort even a queued tail upload immediately.
    const unsubscribe = subscribeSessionEpoch(() => void session.current?.cancel(false));
    return () => {
      unsubscribe();
      const run = session.current;
      if (!run) return;
      if (meeting) {
        // An unexpected unmount in the same account may still have a native
        // tail to flush. Each network operation rechecks the original identity.
        void run.suspend().finally(() => run.cancel(false));
      } else void run.cancel(false);
    };
  }, [lifetime, meeting]);
  useEffect(() => {
    if (meeting && lastSource.current !== source) void session.current?.suspend();
    lastSource.current = source;
  }, [source, meeting]);
  useEffect(() => {
    const suspend = () => {
      void session.current?.suspend();
    };
    if (!focused) suspend();
    const background = AppState.addEventListener("change", (status) => {
      if (status === "background" || (meeting && status === "inactive" && session.current?.isRecording)) {
        suspend();
      }
    });
    return () => background.remove();
  }, [focused, meeting]);
  const start = (
    makeSink: (target: CaptureTarget) => Omit<VoiceSink, "label" | "meeting" | "transcribe">,
  ) => {
    const { selected, user, ws } = route;
    if (session.current || !focused || selected.kind !== "runtime" || !ws || !user) return;
    const epoch = currentSessionEpoch();
    const target = {
      workspaceId: ws,
      agentId,
      runtimeId: selected.runtimeId,
      followAgent: selected.followAgent,
      language: prefs.language,
    };
    const run = new VoiceSession(
      nativeCapture(recorder),
      {
        label: route.label,
        meeting,
        ...makeSink(target),
        async transcribe(audio, signal) {
          if (
            sessionEpochChanged(epoch) ||
            useAuthStore.getState().user?.id !== user ||
            useWorkspaceStore.getState().currentWorkspaceId !== ws
          )
            throw new Error("scope_changed");
          try {
            const text = await api.transcribeVoice(target, audio, signal);
            if (
              signal.aborted ||
              sessionEpochChanged(epoch) ||
              useAuthStore.getState().user?.id !== user ||
              useWorkspaceStore.getState().currentWorkspaceId !== ws
            )
              throw new Error("scope_changed");
            return normalizeVoiceTranscript(text, locale);
          } catch (error) {
            const body = error instanceof ApiError ? error.body : null;
            if (
              body &&
              typeof body === "object" &&
              "error" in body &&
              (body.error === "no_speech" || body.error === "unreliable_transcript")
            ) {
              throw new Error(body.error);
            }
            throw error;
          }
        },
      },
      (snapshot) => {
        if (session.current !== run) return;
        setState(snapshot);
        if (meeting && snapshot.phase === "recording" && override !== undefined) {
          useVoiceOverrides.setState((state) => {
            if (state.values[scope] !== override) return state;
            const values = { ...state.values };
            delete values[scope];
            return { values };
          });
        }
        if (snapshot.phase === "idle") session.current = null;
      },
    );
    session.current = run;
    void run.start();
  };
  return {
    state,
    scope,
    prefs,
    slug,
    explicit,
    route,
    start,
    cancel,
    stop: () => {
      void session.current?.stop();
    },
    pause: () => {
      void session.current?.pause();
    },
    retry: () => {
      void session.current?.retry();
    },
    keepPartial: () => {
      void session.current?.keepPartial();
    },
  };
}
