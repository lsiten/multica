"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { getApi } from "@multica/core/api";
import { chatKeys } from "@multica/core/chat/queries";
import { agentDesktopReadinessOptions } from "@multica/core/runtimes";
import { DesktopControl, type ControlView } from "@multica/core/runtimes/desktop-control";
import { fit } from "@multica/core/runtimes/desktop-gestures";
import type { MirrorVideoProfile } from "@multica/core/types";
import type { TaskOperationPreview } from "@multica/core/types/task-operation-preview";
import { Button } from "@multica/ui/components/ui/button";
import { useT } from "../../../i18n";
import { MirrorDeck } from "./mirror-deck";
import { MirrorVideo } from "./mirror-video";
import { remoteKeyCombo } from "./mirror-keyboard";
import type { useVideoSession } from "./use-video-session";

export function TaskMirrorDeck({ preview, accountId, video, label, exit, profile, changeProfile, sessionId }: {
  preview: Extract<TaskOperationPreview, {kind: "desktop"}>; accountId: string;
  video: ReturnType<typeof useVideoSession>; sessionId: string; label: string; exit: () => void;
  profile: MirrorVideoProfile; changeProfile: (next: MirrorVideoProfile) => void;
}) {
  const { t } = useT("runtimes");
  const client = useQueryClient();
  const binding = preview.source;
  const [source] = useState(binding);
  const scope = { ...binding.resource, accountId };
  const readiness = useQuery(agentDesktopReadinessOptions(scope));
  const [viewport, change] = useState(fit);
  const [view, setView] = useState<ControlView>({ state: "view" });
  const control = useRef<DesktopControl | null>(null);
  useLayoutEffect(() => {
    const api = getApi().vscreen({ ...source.resource, accountId });
    const owner = new DesktopControl(api.taskDesktopControl(sessionId), source.source, setView);
    control.current = owner;
    const release = () => { void owner.stop(); };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") release(); };
    window.addEventListener("blur", release);
    window.addEventListener("pagehide", release);
    window.addEventListener("keydown", escape);
    return () => {
      window.removeEventListener("blur", release);
      window.removeEventListener("pagehide", release);
      window.removeEventListener("keydown", escape);
      owner.dispose(); control.current = null;
    };
  }, [accountId, sessionId, source]);
  const active = view.state === "active";
  const canStop = active || view.state === "waiting" || view.state === "stop_failed";
  const chatId = preview.chat_session_id;
  const target = preview.runtime_name ?? label;
  const quality = video.quality ?? video.metadata?.quality;
  const stop = async () => { if (await control.current?.stop()) exit(); };
  return <MirrorDeck enabled task controlling={active} account={accountId} platform={readiness.data?.platform}
    target={target + " · " + binding.source.sourceId} viewport={viewport} change={change} ratio={quality ? quality.width / quality.height : 16/9}
    exit={() => void stop()} send={event => control.current?.send(event) ?? Promise.resolve(null)} upload={!!readiness.data?.fileUpload}
    finishMotion={() => control.current?.flushMotion()} canCoast={() => control.current?.canCoast() ?? false}
    agent={chatId && preview.agent_name ? {
      name: preview.agent_name,
      send: async (message, file, signal) => {
        const attachment = file ? await getApi().uploadFile(file, { chatSessionId: chatId }, signal) : null;
        signal.throwIfAborted();
        await getApi().sendChatMessage(chatId, message, attachment ? [attachment.id] : undefined,
          { queue: true, workspace: { workspaceId: scope.workspaceId } }, undefined, binding);
        void client.invalidateQueries({ queryKey: chatKeys.messages(chatId) });
      },
    } : undefined}
    options={<>
      <span>{quality?.width} × {quality?.height} · {(video.statistics?.framesPerSecond == null ? "—" : Math.round(video.statistics.framesPerSecond)) + " fps"} · {(video.statistics?.roundTripTimeMs ?? "—") + " ms"}</span>
      <select className="rounded-lg border bg-background p-2" aria-label={t($ => $.vscreen.quality)} value={profile} onChange={async event => {
        const next = event.target.value as MirrorVideoProfile;
        if (await control.current?.stop()) changeProfile(next);
      }}>{(["auto","clear","smooth","saver"] as const).map(value => <option key={value} value={value}>{t($ => $.vscreen[`quality_${value}`])}</option>)}</select>
    </>}>
    {video.stream && <MirrorVideo stream={video.stream} label={label} onFrame={video.onFrame} ready interactive={active}
      zoom={viewport.zoom} pan={viewport} onKeyDown={event => {
        if (!active || event.key === "Escape") return;
        const key = remoteKeyCombo(event.nativeEvent);
        if (key) { event.preventDefault(); void control.current?.send({ action: "press", key }); }
      }} onWheel={(point,event) => {
        event.preventDefault();
        const clamp = (value: number) => Math.min(200, Math.max(-200, Math.round(value)));
        void control.current?.send({ action: "scroll", ...point, dx: clamp(event.deltaX), dy: clamp(event.deltaY) });
      }}/>}
    <div className="absolute left-2 top-2 z-20 flex max-w-[95%] items-center gap-1 rounded-xl bg-black/60 p-1 text-caption text-white">
      <Button size="xs" variant="ghost" onClick={() => void stop()}>{t($ => $.desktop_deck.back)}</Button>
      <span className="truncate">{view.state === "waiting" ? t($ => $.vscreen.waiting_for_approval) : view.state === "busy" ? t($ => $.vscreen.other_controller) :
        view.state === "unknown" || view.state === "stop_failed" ? t($ => $.vscreen.control_failed) : active ? t($ => $.vscreen.you_are_controlling) : t($ => $.vscreen.view_only)}</span>
      <Button size="xs" variant="secondary" disabled={(!canStop && !readiness.data?.ready) || view.state === "stopping" || view.state === "requesting"}
        onClick={() => canStop ? void control.current?.stop() : void control.current?.request()}>
        {t($ => view.state === "waiting" ? $.desktop_deck.cancel : canStop ? $.vscreen.stop_control : $.vscreen.request_control)}
      </Button>
    </div>
  </MirrorDeck>;
}
