"use client";

import { AudioLines, Pause, Play, Square, X } from "@multica/ui/icons";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@multica/ui/components/ui/button";
import {
  useAppendMeetingSegment,
  useCancelMeeting,
  useCreateMeeting,
  useFinishMeeting,
} from "@multica/core/meetings/mutations";
import { useAuthStore } from "@multica/core/auth";
import { registerChatWindowGuard } from "@multica/core/chat/window-guards";
import { useNavigationGuard } from "../../navigation/context";
import { confirmNavigation } from "../../platform/navigation-confirmation";
import { ApiError } from "@multica/core/api";
import { localVoiceTranscriber, useVoiceSettingsStore, DEVICE_VOICE } from "@multica/core/voice";
import { useT, useLocale } from "../../i18n";
import { normalizeVoiceTranscript } from "@multica/core/chat/transcript-locale";
import { openMicrophone } from "../../voice/recorder";
import {runtimeDisplayLabel} from "@multica/core/runtimes/display";
import { MeetingVoiceDestination, useVoiceRoute } from "../../voice/voice-routing";
import type { Meeting } from "@multica/core/types";
import { createMeetingAudioCapture, type MeetingAudioCapture } from "./meeting-audio-capture";

type RecorderState = "idle" | "starting" | "cancelling" | "cancelFailed" | "unconfirmed" | "recording" | "paused" | "finishing" | "complete" | "error";
type LiveSegment = {
  readonly sequence: number;
  readonly text: string;
  readonly startMs: number;
  readonly speaker: string;
};

export function MeetingRecorder(props: Parameters<typeof ScopedMeetingRecorder>[0]) {
  const { workspaceId, agentId } = props;
  // Filters and chat metadata can change while a recording is active.
  // Start captures its own source and destination. Only identity resets it.
  const scope = workspaceId;
  return (
    <MeetingVoiceDestination key={scope} agentId={agentId} explicit={props.runtimeId}>
      <ScopedMeetingRecorder {...props} />
    </MeetingVoiceDestination>
  );
}

function ScopedMeetingRecorder({
  workspaceId,
  agentId,
  chatSessionId,
  groupMeeting,
  runtimeId: defaultRuntime,
  projectId,
  onFinished,
  floating,
  onOpenMeeting,
  disabled,
}: {
  readonly workspaceId: string;
  readonly agentId?: string;
  readonly chatSessionId?: string | null;
  readonly groupMeeting?: boolean;
  readonly runtimeId?: string;
  readonly projectId?: string;
  readonly floating?: boolean;
  readonly onFinished?: (meeting: Meeting) => void;
  readonly onOpenMeeting?: (meetingId: string) => void;
  readonly disabled: boolean;
}) {
  const { t } = useT("chat");
  const locale = useLocale();
  const [state, setState] = useState<RecorderState>("idle");
  const [error, setError] = useState<string>();
  const [liveText, setLiveText] = useState("");
  const [segments, setSegments] = useState<LiveSegment[]>([]);
  const [completedMeeting, setCompletedMeeting] = useState<Meeting>();
  const meetingId = useRef<string | undefined>(undefined);
  const sequence = useRef(0);
  const recorded = useRef(0);
  const capturedMs = useRef(0);
  const capture = useRef<MeetingAudioCapture | undefined>(undefined);
  const stopping = useRef(false);
  const finalizeCapture = useRef<(() => Promise<void>) | undefined>(undefined);
  const stream = useRef<MediaStream | undefined>(undefined);
  const abort = useRef<AbortController | undefined>(undefined);
  const pending = useRef(Promise.resolve());
  const unacknowledged = useRef<(() => Promise<void>)[]>([]);
  const [retryingSegments, setRetryingSegments] = useState(false);
  const transcriptionFailed = useRef(false);
  const captureInterrupted = useRef(false);
  const createMeeting = useCreateMeeting();
  const appendSegment = useAppendMeetingSegment();
  const finishMeeting = useFinishMeeting();
  const cancelMeeting = useCancelMeeting();
  const route = useVoiceRoute();
  const once = route?.meetingChoice;
  const runtimeId = once?.value || defaultRuntime;
  const {t:settings} = useT("settings");
  const [destination, setDestination] = useState("");
  const starting = useRef(false);
  const transcribe = useRef<((blob: Blob, signal: AbortSignal) => Promise<string>) | undefined>(undefined);
  const mounted = useRef(false);
  const owner = useRef<string | undefined>(undefined);
  const sameAccount = () => owner.current === useAuthStore.getState?.().user?.id;
  const cancelling = useRef(false);

  const flushCapture = useCallback(() => {
    if (stopping.current || !capture.current) return;
    stopping.current = true;
    const flushed = capture.current.stop();
    stream.current?.getTracks().forEach((track) => track.stop());
    void flushed.catch(() => {
      transcriptionFailed.current = true;
    }).then(() => finalizeCapture.current?.());
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (meetingId.current && sameAccount()) {
        // Forced unmounts cannot display a prompt. Flush the last audio and
        // retain the meeting even if the final response never arrives.
        flushCapture();
      } else {
        abort.current?.abort();
        capture.current?.cancel();
        stream.current?.getTracks().forEach((track) => track.stop());
      }
    };
  }, [flushCapture]);

  const busy = state !== "idle" && state !== "error" && state !== "complete";
  const guard = useCallback(() => {
    if (!busy || (!meetingId.current && !starting.current)) return true;
    if (state === "unconfirmed" || state === "cancelFailed") {
      return confirmNavigation({
        message: t(($) => $.input.meeting_leave_unconfirmed),
        cancelLabel: t(($) => $.input.meeting_stay),
        confirmLabel: t(($) => $.input.meeting_leave_anyway),
      });
    }
    if ((state === "recording" || state === "paused") && confirmNavigation({
      message: t(($) => $.input.meeting_leave),
      cancelLabel: t(($) => $.input.meeting_stay),
      confirmLabel: t(($) => $.input.meeting_stop),
    })) {
      setState("finishing");
      flushCapture();
    }
    // Keep the controls mounted until the save/cancel is confirmed.
    return false;
  }, [busy, state, t, flushCapture]);
  useNavigationGuard(guard, busy);
  useEffect(() => {
    return floating && busy ? registerChatWindowGuard(guard) : undefined;
  }, [busy, floating, guard]);

  const discard = async (failed = false) => {
    if (cancelling.current) return;
    const id = meetingId.current;
    cancelling.current = true;
    stopping.current = true;
    abort.current?.abort();
    capture.current?.cancel();
    capture.current = undefined;
    finalizeCapture.current = undefined;
    unacknowledged.current = [];
    stream.current?.getTracks().forEach((track) => track.stop());
    setState("cancelling");
    try {
      if (id && sameAccount()) {
        const result = await cancelMeeting.mutateAsync({ meetingId: id, workspace: workspaceId });
        if (!sameAccount()) return;
        if (result.status === "ready") {
          meetingId.current = undefined;
          setCompletedMeeting(result);
          setState("complete");
          return;
        }
      }
      meetingId.current = undefined;
      setState(failed ? "error" : "idle");
      setError(failed ? t(($) => $.input.meeting_failed) : undefined);
    } catch {
      setState("cancelFailed");
    } finally {
      cancelling.current = false;
    }
  };

  const transcribeChunk = (blob: Blob, startMs: number, endMs: number) => {
    const currentMeetingId = meetingId.current;
    const signal = abort.current?.signal;
    if (!currentMeetingId || !signal || blob.size === 0) return;
    const index = sequence.current++;
    capturedMs.current = endMs;
    let transcript: string | undefined;
    const write = async () => {
      if (signal.aborted || !sameAccount() || !transcribe.current) return;
      if (transcript === undefined) {
        const text = await transcribe.current(blob, signal);
        if (!text.trim() || signal.aborted || !sameAccount()) return;
        transcript = normalizeVoiceTranscript(text.trim(), locale);
      }
      const normalizedText = transcript;
      await appendSegment.mutateAsync({
        meetingId: currentMeetingId,
        workspace: workspaceId,
        data: {
          sequence: index,
          start_ms: startMs,
          end_ms: endMs,
          speaker_label: "",
          text: normalizedText,
          is_final: true,
        },
      });
      if (signal.aborted || !sameAccount()) return;
      recorded.current++;
      setLiveText(normalizedText);
      setSegments((current) => [
        ...current,
        { sequence: index, text: normalizedText, startMs, speaker: "" },
      ]);
    };
    pending.current = pending.current.then(async () => {
      if (signal.aborted) return;
      if (unacknowledged.current.length) {
        unacknowledged.current.push(write);
        return;
      }
      try {
        await write();
      } catch (cause) {
        if (signal.aborted || (cause instanceof ApiError && cause.message === "no_speech")) return;
        // An append may have committed before the connection failed. Retain
        // the original sequence and text until the same write is confirmed.
        unacknowledged.current.push(write);
        transcriptionFailed.current = true;
        capture.current?.pause();
        stream.current?.getTracks().forEach((track) => {
          track.enabled = false;
        });
        if (!stopping.current) setState("paused");
        setError(t(($) => $.input.meeting_partial));
      }
    });
  };

  const stop = () => {
    if (stopping.current || (state !== "recording" && state !== "paused")) return;
    setState("finishing");
    flushCapture();
  };

  const togglePause = () => {
    if (transcriptionFailed.current || captureInterrupted.current || stopping.current) return;
    if (state === "recording") {
      capture.current?.pause();
      stream.current?.getTracks().forEach((track) => {
        track.enabled = false;
      });
      setState("paused");
    } else if (state === "paused") {
      capture.current?.resume();
      stream.current?.getTracks().forEach((track) => {
        track.enabled = true;
      });
      setState("recording");
    }
  };

  const start = async () => {
    if (disabled || starting.current || (state !== "idle" && state !== "error")) return;
    const selected = route?.destination;
    if (
      !selected ||
      selected.kind === "unavailable" ||
      (runtimeId === DEVICE_VOICE && selected.kind !== "device") ||
      (runtimeId &&
        runtimeId !== DEVICE_VOICE &&
        (selected.kind !== "runtime" || selected.runtimeId !== runtimeId))
    )
      return;
    transcribe.current =
      selected.kind === "runtime" ? route.remote?.transcribe : (localVoiceTranscriber() ?? undefined);
    if (!transcribe.current) {
      setError(t(($) => $.input.voice_unconfigured));
      return;
    }
    setDestination(route.label);
    setError(undefined);
    setLiveText("");
    setSegments([]);
    setCompletedMeeting(undefined);
    if (!navigator.mediaDevices?.getUserMedia || typeof AudioContext === "undefined") {
      setError(t(($) => $.input.voice_unsupported));
      setState("error");
      return;
    }
    starting.current = true;
    setState("starting");
    owner.current = useAuthStore.getState?.().user?.id;
    const controller = new AbortController();
    abort.current = controller;
    const { language, deviceId } = useVoiceSettingsStore.getState();
    let audioCapture: MeetingAudioCapture | undefined;
    try {
      const media = await openMicrophone(deviceId);
      if (controller.signal.aborted) {
        media.getTracks().forEach((track) => track.stop());
        return;
      }
      stream.current = media;
      try {
        audioCapture = createMeetingAudioCapture({
          stream: media,
          onChunk: transcribeChunk,
          onError: () => {
            if (controller.signal.aborted || stopping.current) return;
            captureInterrupted.current = true;
            media.getTracks().forEach((track) => track.stop());
            setError(t(($) => $.input.meeting_partial));
            setState("paused");
          },
        });
      } catch {
        media.getTracks().forEach((track) => track.stop());
        throw new Error("meeting audio capture unavailable");
      }
      const meeting = await createMeeting.mutateAsync({
        workspace: workspaceId,
        data: {
          project_id: projectId,
          source_type: chatSessionId ? (groupMeeting ? "group" : "chat") : "workspace",
          source_chat_session_id: chatSessionId ?? undefined,
          source_agent_id: agentId,
          runtime_id: selected.kind === "runtime" ? selected.runtimeId : undefined,
          transcription_source: selected.kind,
          language,
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai",
        },
      });
      if (controller.signal.aborted || !sameAccount()) {
        audioCapture.cancel();
        media.getTracks().forEach((track) => track.stop());
        return;
      }
      meetingId.current = meeting.id;
      sequence.current = 0;
      recorded.current = 0;
      transcriptionFailed.current = false;
      captureInterrupted.current = false;
      pending.current = Promise.resolve();
      unacknowledged.current = [];
      setRetryingSegments(false);
      stopping.current = false;
      capturedMs.current = 0;
      const finalize = async () => {
        finalizeCapture.current = undefined;
        capture.current = undefined;
        await pending.current;
        if (meetingId.current === meeting.id && !controller.signal.aborted && sameAccount()) {
          if (unacknowledged.current.length) {
            setRetryingSegments(true);
            const retry = async () => {
              try {
                while (unacknowledged.current.length && !controller.signal.aborted && sameAccount()) {
                  await unacknowledged.current[0]!();
                  unacknowledged.current.shift();
                }
                if (controller.signal.aborted || !sameAccount()) return;
                transcriptionFailed.current = false;
                setRetryingSegments(false);
                await finalize();
              } catch {
                if (!controller.signal.aborted) setState("unconfirmed");
              }
            };
            finalizeCapture.current = retry;
            setState("unconfirmed");
            return;
          }
          if (recorded.current === 0) {
            if (mounted.current) await discard(true);
            return;
          }
          try {
            const finishedMeetingId = meetingId.current;
            if (transcriptionFailed.current || captureInterrupted.current) {
              const end = capturedMs.current;
              await appendSegment.mutateAsync({
                meetingId: finishedMeetingId,
                workspace: workspaceId,
                data: {
                  sequence: sequence.current,
                  start_ms: end,
                  end_ms: end,
                  is_final: true,
                  speaker_label: "",
                  text: t(($) => $.input.meeting_incomplete),
                },
              });
              transcriptionFailed.current = false;
              captureInterrupted.current = false;
            }
            if (controller.signal.aborted || !sameAccount()) return;
            const finishedMeeting = await finishMeeting.mutateAsync({
              meetingId: finishedMeetingId,
              workspace: workspaceId,
            });
            if (controller.signal.aborted) return;
            meetingId.current = undefined;
            if (!mounted.current || !sameAccount()) return;
            onFinished?.(finishedMeeting);
            setCompletedMeeting(finishedMeeting);
            setState("complete");
          } catch {
            if (controller.signal.aborted) return;
            // Finishing is idempotent. A lost response may already have saved
            // the minutes, so never convert it into a destructive cancel.
            finalizeCapture.current = finalize;
            setState("unconfirmed");
          }
        }
      };
      finalizeCapture.current = finalize;
      capture.current = audioCapture;
      const interrupted = () => {
        if (stopping.current || controller.signal.aborted) return;
        captureInterrupted.current = true;
        audioCapture?.pause();
        media.getTracks().forEach((track) => track.stop());
        setError(t(($) => $.input.meeting_partial));
        setState("paused");
      };
      for (const track of media.getAudioTracks()) {
        track.addEventListener("ended", interrupted, { once: true, signal: controller.signal });
      }
      audioCapture.start();
      once?.change("");
      if (media.getAudioTracks().some((track) => track.readyState === "ended")) interrupted();
      else setState("recording");
    } catch {
      audioCapture?.cancel();
      if (controller.signal.aborted) return;
      if (meetingId.current) {
        await discard(true);
        return;
      }
      stream.current?.getTracks().forEach((track) => track.stop());
      setError(t(($) => $.input.voice_failed));
      setState("error");
    } finally {
      starting.current = false;
    }
  };

  if (state === "cancelling" || state === "cancelFailed") {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <span role={state === "cancelFailed" ? "alert" : "status"} className="text-caption">
          {state === "cancelFailed" ? t(($) => $.input.meeting_cancel_failed) : t(($) => $.input.meeting_cancelling)}
        </span>
        {state === "cancelFailed" && (
          <Button size="sm" onClick={() => void discard()}>{t(($) => $.input.scope_retry)}</Button>
        )}
      </div>
    );
  }

  if (state === "unconfirmed" && meetingId.current) {
    const id = meetingId.current;
    return (
      <div className="flex flex-wrap items-center gap-2">
        <span role="alert" className="text-caption text-warning">
          {t(($) => $.input.meeting_action_failed)}
        </span>
        <Button
          size="sm"
          onClick={() => {
            setState("finishing");
            void finalizeCapture.current?.();
          }}
        >
          {t(($) => $.input.scope_retry)}
        </Button>
        {retryingSegments && segments.length > 0 && (
          <Button size="sm" variant="outline" onClick={() => {
            unacknowledged.current = [];
            captureInterrupted.current = true;
            setState("finishing");
            void finalizeCapture.current?.();
          }}>
            {t(($) => $.input.meeting_keep_partial)}
          </Button>
        )}
        {retryingSegments && (
          <Button size="sm" variant="ghost" onClick={() => void discard()}>
            {t(($) => $.input.meeting_cancel)}
          </Button>
        )}
        {onOpenMeeting && (
          <Button size="sm" variant="outline" onClick={() => onOpenMeeting(id)}>
            {t(($) => $.input.meeting_details)}
          </Button>
        )}
      </div>
    );
  }

  if (state === "complete" && completedMeeting)
    return (
      <MeetingCompletedSurface
        meeting={completedMeeting}
        onClose={() => {
          setCompletedMeeting(undefined);
          setState("idle");
        }}
        onOpenDocument={onOpenMeeting}
      />
    );
  if (state === "recording" || state === "paused" || state === "finishing")
    return (
      <MeetingLiveSurface
        destination={destination}
        error={error}
        state={state}
        segments={segments}
        liveText={liveText}
        onPause={togglePause}
        onStop={stop}
        onCancel={() => void discard()}
      />
    );
  const label = route?.label ?? t(($) => $.input.voice_unconfigured);
  return (
    <div className="inline-flex min-w-0 items-center gap-1">
    {!agentId && !runtimeId && route?.destination.kind === "unavailable" && route.destination.reason !== "pending" &&
      <span className="text-caption text-muted-foreground">{t(($) => $.input.meeting_select_runtime)}</span>}
    {once ? (
      <select
        className="h-6 min-w-0 max-w-32 truncate rounded-md border border-surface-border bg-surface-raised px-1 text-caption"
        title={t(($)=>$.input.meeting_once)+" · "+label}
        aria-label={t(($)=>$.input.meeting_once)}
        value={once.value}
        disabled={createMeeting.isPending}
        onChange={event=>once.change(event.target.value)}
      >
        <option value="">{once.value ? t(($)=>$.input.meeting_default) : label}</option>
        {once.desktop && <option value={DEVICE_VOICE}>{settings(($)=>$.voice_readiness.local)}</option>}
        {once.value && once.value!==DEVICE_VOICE && !once.hosts.some(host=>host.id===once.value) &&
          <option value={once.value} disabled>{label}</option>}
        {once.hosts.map(host=><option key={host.id} value={host.id} disabled={host.status!=="online"}>{runtimeDisplayLabel(host)}</option>)}
      </select>
    ) : <span title={label} className="max-w-24 truncate text-caption text-muted-foreground">{label}</span>}
    <Button
      size="icon-sm"
      variant="ghost"
      disabled={disabled || busy || !route || route.destination.kind === "unavailable" || createMeeting.isPending}
      aria-label={error ?? t(($) => $.input.meeting_start)}
      title={error ?? t(($) => $.input.meeting_start) + " · " + label}
      aria-description={label}
      onClick={() => void start()}
    >
      <AudioLines aria-hidden="true" />
    </Button>
    </div>
  );
}

function MeetingLiveSurface({
  state,
  segments,
  liveText,
  destination,
  error,
  onPause,
  onStop,
  onCancel,
}: {
  readonly destination: string;
  readonly error?: string;
  readonly state: RecorderState;
  readonly segments: readonly LiveSegment[];
  readonly liveText: string;
  readonly onPause: () => void;
  readonly onStop: () => void;
  readonly onCancel: () => void;
}) {
  const { t } = useT("chat");
  const feedRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (feedRef.current) feedRef.current.scrollTop = feedRef.current.scrollHeight;
  }, [segments.length]);
  const paused = state === "paused";
  const finishing = state === "finishing";
  return (
    <div
      className="fixed inset-0 pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] z-50 flex min-h-0 flex-col bg-background text-foreground"
      data-meeting-live-surface
    >
      {error && (
        <p role="alert" className="px-4 py-2 text-body text-warning">
          {error}
        </p>
      )}
      <header className="flex h-14 shrink-0 items-center justify-between border-b border-border/70 px-5">
        <div className="flex items-center gap-3">
          <AudioLines className="text-brand" aria-hidden="true" />
          <div>
            <h1 className="font-semibold">{t(($) => $.input.meeting_recording)}</h1>
            <p className="text-caption text-muted-foreground">
              {paused
                ? t(($) => $.input.meeting_pause)
                : finishing
                  ? t(($) => $.input.meeting_finishing)
                  : destination}
            </p>
          </div>
        </div>
        <Button size="sm" variant="ghost" disabled={finishing} onClick={onCancel}>
          <X aria-hidden="true" />
          {t(($) => $.input.meeting_cancel)}
        </Button>
      </header>
      <div className="grid min-h-0 flex-1 grid-rows-2 md:grid-rows-1 md:grid-cols-[minmax(0,1fr)_minmax(320px,38vw)]">
        <section className="relative flex min-h-0 flex-col items-center justify-center overflow-hidden bg-muted/20 p-8">
          <div className="flex size-32 items-center justify-center rounded-full border border-brand/30 bg-brand/10">
            <AudioLines className="size-14 text-brand" aria-hidden="true" />
          </div>
          <p className="mt-5 max-w-xl text-center text-title text-muted-foreground">
            {liveText || t(($) => $.input.meeting_recording)}
          </p>
          <div className="absolute bottom-8 flex items-center gap-3">
            <Button
              size="icon"
              variant="secondary"
              disabled={finishing || !!error}
              aria-label={paused ? t(($) => $.input.meeting_resume) : t(($) => $.input.meeting_pause)}
              onClick={onPause}
            >
              {paused ? <Play aria-hidden="true" /> : <Pause aria-hidden="true" />}
            </Button>
            <Button size="lg" variant="destructive" disabled={finishing} onClick={onStop}>
              <Square aria-hidden="true" />
              {finishing ? t(($) => $.input.meeting_finishing) : t(($) => $.input.meeting_stop)}
            </Button>
          </div>
        </section>
        <aside className="flex min-h-0 flex-col border-l border-border/70 bg-background">
          <div className="border-b border-border/70 px-4 py-3">
            <h2 className="font-semibold">{t(($) => $.input.meeting_transcript)}</h2>
            <p className="text-caption text-muted-foreground">{t(($) => $.input.meeting_recording)}</p>
          </div>
          <div
            ref={feedRef}
            className="flex min-h-0 flex-1 flex-col justify-end gap-3 overflow-y-auto p-4"
            aria-live="polite"
          >
            {segments.map((segment) => (
              <div key={segment.sequence} className="rounded-lg border border-border/70 bg-muted/30 p-3">
                <div className="mb-1 flex items-center justify-between gap-2 text-caption text-muted-foreground">
                  <span>{segment.speaker}</span>
                  <span>{formatLiveTime(segment.startMs)}</span>
                </div>
                <p className="whitespace-pre-wrap text-body leading-6">{segment.text}</p>
              </div>
            ))}
            {!segments.length && (
              <p className="text-center text-body text-muted-foreground">
                {t(($) => $.input.meeting_recording)}
              </p>
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}

function MeetingCompletedSurface({
  meeting,
  onClose,
  onOpenDocument,
}: {
  readonly meeting: Meeting;
  readonly onClose: () => void;
  readonly onOpenDocument?: (meetingId: string) => void;
}) {
  const { t } = useT("chat");
  return (
    <div
      className="fixed inset-0 pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] z-50 flex min-h-0 flex-col bg-background"
      data-meeting-complete-surface
    >
      <header className="flex h-14 shrink-0 items-center justify-between border-b border-border/70 px-5">
        <div>
          <h1 className="font-semibold">{t(($) => $.input.meeting_page_title)}</h1>
          <p className="text-caption text-muted-foreground">{meeting.title}</p>
        </div>
        <Button size="sm" variant="ghost" onClick={onClose}>
          {t(($) => $.input.meeting_back)}
        </Button>
      </header>
      <main className="min-h-0 flex-1 overflow-auto p-6">
        <article className="mx-auto max-w-3xl space-y-6 rounded-xl border border-border/70 bg-background p-6 shadow-surface">
          <div>
            <h2 className="text-title-lg font-semibold">{meeting.title}</h2>
            <p className="mt-1 text-body text-muted-foreground">
              {meeting.topic || t(($) => $.input.meeting_empty)}
            </p>
          </div>
          <section>
            <h3 className="font-semibold">{t(($) => $.input.meeting_summary)}</h3>
            <p className="mt-2 whitespace-pre-wrap text-body leading-6 text-muted-foreground">
              {meeting.summary || t(($) => $.input.meeting_empty)}
            </p>
          </section>
          <section>
            <h3 className="font-semibold">{t(($) => $.input.meeting_decisions)}</h3>
            <MeetingBulletList items={meeting.decisions} empty={t(($) => $.input.meeting_empty)} />
          </section>
          <section>
            <h3 className="font-semibold">{t(($) => $.input.meeting_action_items)}</h3>
            <MeetingBulletList items={meeting.action_items} empty={t(($) => $.input.meeting_empty)} />
          </section>
          <div className="flex flex-wrap gap-2">
            {onOpenDocument && <Button onClick={() => {
              onClose();
              onOpenDocument(meeting.id);
            }}>
              {t(($) => $.input.meeting_edit_document)}
            </Button>}
            <Button variant="secondary" onClick={onClose}>
              {t(($) => $.input.meeting_back)}
            </Button>
          </div>
        </article>
      </main>
    </div>
  );
}

function MeetingBulletList({ items, empty }: { readonly items: readonly string[]; readonly empty: string }) {
  return items.length ? (
    <ul className="mt-2 list-disc space-y-1 pl-5 text-body text-muted-foreground">
      {items.map((item, index) => (
        <li key={`${index}-${item}`}>{item}</li>
      ))}
    </ul>
  ) : (
    <p className="mt-2 text-body text-muted-foreground">{empty}</p>
  );
}

function formatLiveTime(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
}
