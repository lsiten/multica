"use client";

import { createContext, useCallback, useContext, useId, useLayoutEffect, useState, type ReactNode } from "react";
import { useQueries, useQuery, type QueryFunctionContext } from "@tanstack/react-query";
import { ApiError, api } from "@multica/core/api";
import { useTaskMessages } from "@multica/core/chat/queries";
import { useAuthStore } from "@multica/core/auth";
import type { MirrorVideoProfile } from "@multica/core/types";
import { desktopPreviewStep, readTaskPreviewStatus, type TaskOperationPreview } from "@multica/core/types/task-operation-preview";
import { Button } from "@multica/ui/components/ui/button";
import { Maximize2, Minimize2, X } from "@multica/ui/icons";
import { useT } from "../../../i18n";
import { TaskMirrorDeck } from "./task-mirror-deck";
import { MirrorVideo } from "./mirror-video";
import { useVideoSession } from "./use-video-session";

type CandidateTask = { readonly id: string; readonly status: string; readonly issue_id?: string; readonly issue_title?: string; readonly started_at?: string | null; readonly created_at?: string };
type Preview = { readonly task: CandidateTask; readonly workspaceId: string; readonly title?: string; readonly value: TaskOperationPreview };
type Registration = { readonly owner: string; readonly surface: string; readonly candidates: readonly Preview[] };
type Register = (owner: string, registration: Registration | null) => void;
const PreviewContext = createContext<Register | null>(null);

export function TaskPreviewProvider({ children }: { readonly children: ReactNode }) {
  const [registrations, setRegistrations] = useState<readonly Registration[]>([]);
  const [dismissed, setDismissed] = useState<{ readonly surface: string; readonly relation: string } | null>(null);
  const [chosen, setChosen] = useState<string | null>(null);
  const register = useCallback<Register>((owner, registration) => {
    setRegistrations((current) => {
      const index = current.findIndex((entry) => entry.owner === owner);
      if (registration === null) return index < 0 ? current : current.filter((entry) => entry.owner !== owner);
      if (index < 0) return [...current, registration];
      return current.map((entry) => entry.owner === owner ? registration : entry);
    });
  }, []);
  const active = registrations.at(-1);
  const candidates = active?.candidates ?? [];
  const preview = candidates.find((entry) => entry.task.id === chosen) ?? candidates[0];
  const accountId = useAuthStore((state) => state.user?.id);
  const { t } = useT("runtimes");

  return <PreviewContext.Provider value={register}>
    {children}
    {accountId && preview && active && (dismissed && (dismissed.surface === active.surface || candidates.some((candidate) => (candidate.task.issue_id || candidate.task.id) === dismissed.relation))
      ? <Button className="fixed bottom-20 right-4 z-40 md:bottom-12" variant="outline" onClick={() => setDismissed(null)}>{t(($) => $.task_preview.open)}</Button>
      : <TaskPreview key={JSON.stringify([accountId, preview.task.id, preview.value.id])}
          accountId={accountId} preview={preview} candidates={candidates} choice={chosen} choose={setChosen}
          close={() => setDismissed({ surface: active.surface, relation: preview.task.issue_id || preview.task.id })} />)}
  </PreviewContext.Provider>;
}

export function useTaskPreviews(workspaceId: string, surface: string | null, tasks: readonly CandidateTask[] | undefined, title?: string) {
  const register = useContext(PreviewContext);
  const owner = useId();
  const accountId = useAuthStore((state) => state.user?.id);
  const running = register && accountId && surface ? (tasks ?? []).filter((task) => task.status === "running") : [];
  const previews = useQueries({ queries: running.map((task) => ({
    queryKey: ["task-operation-preview", workspaceId, accountId, task.id, "status"],
    queryFn: ({ signal, client, queryKey }: QueryFunctionContext) => readTaskPreviewStatus(
      () => api.getTaskOperationPreview(workspaceId, task.id, false, signal),
      client.getQueryData<TaskOperationPreview | null>(queryKey),
      (error) => error instanceof ApiError ? error.status : undefined,
    ),
    refetchInterval: 3000,
    retry: false,
  })) });
  const candidates = running.flatMap((task, index): Preview[] => {
    const value = previews[index]?.data;
    if (!value || previews[index]?.isError) return [];
    return [{ task, workspaceId, title: task.issue_title ?? title, value }];
  }).sort((a, b) => (b.task.started_at ?? b.task.created_at ?? "").localeCompare(a.task.started_at ?? a.task.created_at ?? "") || a.task.id.localeCompare(b.task.id));
  const signature = JSON.stringify(candidates);
  useLayoutEffect(() => {
    if (!register || !surface) return;
    return () => register(owner, null);
  }, [register, surface, owner]);
  useLayoutEffect(() => {
    if (!register || !surface) return;
    register(owner, { owner, surface, candidates });
    // The serialized descriptors fully specify the active preview sources.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [register, surface, owner, signature]);
}

function TaskPreview({ accountId, preview, candidates, choice, choose, close }: {
  readonly accountId: string; readonly preview: Preview; readonly candidates: readonly Preview[];
  readonly choice: string | null; readonly choose: (id: string | null) => void; readonly close: () => void;
}) {
  const { t } = useT("runtimes");
  const { t: settings } = useT("settings");
  const [expanded, setExpanded] = useState(false);
  const id = preview.task.id;
  const label = preview.title ?? t(($) => $.task_preview.open);
  const transcript = useTaskMessages({ id, completed_at: null }, true, preview.value.kind === "desktop");
  const waiting = preview.value.kind === "device" && preview.value.waiting_for_device === true;
  const step = waiting ? "waiting_for_device" : preview.value.kind === "desktop" ? desktopPreviewStep(transcript.data) ?? "desktop" : preview.value.kind;
  const runningStep = preview.value.kind === "web" || preview.value.kind === "device" ? preview.value.step : undefined;
  const stepKind = runningStep?.kind;
  const full = expanded && preview.value.kind === "desktop";
  return <aside aria-label={label} className={full ? "fixed inset-0 z-50 pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] flex h-dvh flex-col bg-background" : `fixed bottom-20 right-4 z-40 overflow-hidden rounded-xl border bg-popover text-popover-foreground shadow-floating md:bottom-12 ${expanded ? "w-[min(calc(100vw-2rem),48rem)]" : "w-[min(calc(100vw-2rem),22rem)]"}`}>
    <header className="flex min-w-0 items-center gap-1 border-b px-2 py-1">
      {candidates.length > 1 ? <select aria-label={t(($) => $.task_preview.source)} value={choice === id ? id : ""} className="min-w-0 flex-1 truncate bg-transparent text-caption" onChange={(event) => choose(event.currentTarget.value || null)}>
        <option value="">{t(($) => $.task_preview.follow)} · {label}</option>
        {candidates.map((item) => <option key={item.task.id} value={item.task.id}>{item.title ?? item.task.id.slice(0, 8)}</option>)}
      </select> : <span className="min-w-0 flex-1 truncate text-caption font-medium">{label}</span>}
      <Button variant="ghost" size="icon-sm" aria-label={t(($) => expanded ? $.task_preview.shrink : $.task_preview.expand)} onClick={() => setExpanded(!expanded)}>
        {expanded ? <Minimize2 aria-hidden /> : <Maximize2 aria-hidden />}
      </Button>
      <Button variant="ghost" size="icon-sm" aria-label={t(($) => $.task_preview.close)} onClick={close}><X aria-hidden /></Button>
    </header>
    {!waiting && <div className={full ? "relative flex min-h-0 flex-1 bg-black" : "relative flex aspect-video max-h-[65dvh] items-center justify-center bg-muted"}>
      {preview.value.kind === "desktop"
        ? <DesktopPreview key={id} accountId={accountId} taskId={id} preview={preview.value} full={full} exit={() => setExpanded(false)} label={label} />
        : <SandboxPreview accountId={accountId} preview={preview} label={label} />}
    </div>}
    <p role={waiting ? "status" : undefined} className="truncate border-t px-2 py-1 text-caption text-muted-foreground">
      {runningStep ? t(($) => $.task_preview.scenario_step, {
        index: runningStep.index, total: runningStep.total, action: stepKind && stepKind !== "inspect" ? settings(($) => $.sandbox_testing.step_kind[stepKind]) : t(($) => $.task_preview.inspecting),
      }) : t(($) => $.task_preview[step])}
    </p>
  </aside>;
}

function DesktopPreview({ accountId, taskId, preview, full, exit, label }: {
  full: boolean; exit: () => void;
  readonly accountId: string; readonly taskId: string; readonly preview: Extract<TaskOperationPreview, {kind: "desktop"}>; readonly label: string;
}) {
  const { t } = useT("runtimes");
  const [profile, changeProfile] = useState<MirrorVideoProfile>("saver");
  const binding = preview.source;
  const video = useVideoSession({ ...binding.resource, accountId }, binding, 0, profile, true, taskId);
  if (full && video.sessionId && video.stream && video.state === "streaming") {
    return <TaskMirrorDeck key={video.sessionId + ":" + video.metadata?.geometryRevision} sessionId={video.sessionId}
      accountId={accountId} preview={preview} video={video} label={label} exit={exit} profile={profile} changeProfile={changeProfile} />;
  }
  return <>
    {video.stream && video.state !== "failed" && <MirrorVideo stream={video.stream} label={label} onFrame={video.onFrame} ready={video.state === "streaming"} />}
    {video.state !== "streaming" && <span role="status" className="absolute max-w-[90%] rounded-md bg-popover px-2 py-1 text-caption">
      {t(($) => video.state === "failed" ? $.task_preview.unavailable : $.task_preview.connecting)}
    </span>}
  </>;
}

function SandboxPreview({ accountId, preview, label }: { readonly accountId: string; readonly preview: Preview; readonly label: string }) {
  const { t, i18n } = useT("runtimes");
  const current = useQuery({
    queryKey: ["task-operation-preview", preview.workspaceId, accountId, preview.task.id, preview.value.id, "frame"],
    queryFn: ({ signal }) => api.getTaskOperationPreview(preview.workspaceId, preview.task.id, true, signal),
    refetchInterval: 1200,
    retry: false,
    gcTime: 0,
  });
  const data = current.isError || !current.isFetchedAfterMount ? null : current.data;
  const frame = !data || data.kind === "desktop" || data.id !== preview.value.id ? null : data.frame;
  return frame
    ? <>
        <img alt={label} className="max-h-full w-full object-contain" src={`data:image/png;base64,${frame.png}`} />
        <time dateTime={frame.captured_at} className="absolute bottom-1 right-1 rounded-sm bg-popover px-1 text-caption text-muted-foreground">
          {t(($) => $.task_preview.screenshot_time, { time: new Intl.DateTimeFormat(i18n.resolvedLanguage, { timeStyle: "medium" }).format(new Date(frame.captured_at)) })}
        </time>
      </>
    : <span role="status" className="px-2 text-caption">{t(($) => current.isError ? $.task_preview.unavailable : $.task_preview[preview.value.kind])}</span>;
}
