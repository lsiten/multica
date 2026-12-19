import { createContext, useCallback, useContext, useId, useLayoutEffect, useMemo, useState, type ReactNode } from "react";
import { Image, View } from "react-native";
import { useIsFocused } from "expo-router";
import { useQueries, useQuery, type QueryFunctionContext } from "@tanstack/react-query";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { readSentDocumentReferences } from "@multica/core/chat/document-reference";
import type { ChatMessage, ChatPendingTask } from "@multica/core/types";
import { desktopPreviewStep, readTaskPreviewStatus, type TaskOperationPreview } from "@multica/core/types/task-operation-preview";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { ApiError, api } from "@/data/api";
import { useAuthStore } from "@/data/auth-store";
import { runTranscriptMessagesOptions } from "@/data/queries/chat";
import { issueActiveTasksOptions } from "@/data/queries/issues";
import { useT } from "@/lib/i18n";
import { TaskDesktopStream } from "./task-desktop-stream";

type Task = { readonly id: string; readonly issue_id?: string; readonly issue_title?: string; readonly status?: string; readonly started_at?: string | null; readonly created_at?: string };
type Candidate = { readonly task: Task; readonly preview: TaskOperationPreview; readonly title?: string | null };
type Active = { readonly owner: string; readonly surface: string; readonly candidates: readonly Candidate[] };
type Register = (owner: string, active: Active | null) => void;
const PreviewContext = createContext<Register | null>(null);

export function MobileTaskPreviewProvider({ workspaceId, children }: { readonly workspaceId: string; readonly children: ReactNode }) {
  const [active, setActive] = useState<Active | null>(null);
  const [dismissed, setDismissed] = useState<{ readonly surface: string; readonly relation: string } | null>(null);
  const [selection, setSelection] = useState<string | null>(null);
  const accountId = useAuthStore((state) => state.user?.id);
  const { t } = useT("common");
  const insets = useSafeAreaInsets();
  const register = useCallback<Register>((owner, next) => {
    setActive((previous) => next ?? (previous?.owner === owner ? null : previous));
  }, []);
  const candidates = active?.candidates ?? [];
  const item = candidates.find((candidate) => candidate.task.id === selection) ?? candidates[0];
  const hidden = active && dismissed && (active.surface === dismissed.surface || candidates.some(({ task }) => (task.issue_id || task.id) === dismissed.relation));
  const next = item && candidates[(candidates.findIndex((candidate) => candidate.task.id === item.task.id) + 1) % candidates.length];
  return <PreviewContext.Provider value={register}>
    {children}
    {accountId && active && item && (
      <View className="absolute right-3 z-50 items-end" pointerEvents="box-none" style={{ bottom: insets.bottom + 64 }}>
        {hidden ? <Button variant="outline" size="sm" onPress={() => setDismissed(null)}><Text>{t("task_preview.open")}</Text></Button> :
          <MobilePreview accountId={accountId} workspaceId={workspaceId} candidate={item} next={next?.task.id !== item.task.id ? next?.task.id : undefined}
            onSwitch={setSelection} onClose={() => setDismissed({ surface: active.surface, relation: item.task.issue_id || item.task.id })} />}
      </View>
    )}
  </PreviewContext.Provider>;
}

export function useMobileTaskPreviews(workspaceId: string | null, surface: string | null, tasks: readonly Task[], title?: string | null) {
  const owner = useId();
  const register = useContext(PreviewContext);
  const focused = useIsFocused();
  const accountId = useAuthStore((state) => state.user?.id);
  const running = register && focused && surface && workspaceId && accountId ? tasks.filter((task) => task.status === "running") : [];
  const reads = useQueries({ queries: running.map((task) => ({
    queryKey: ["task-operation-preview", workspaceId, accountId, task.id, "status"],
    queryFn: ({ signal, client, queryKey }: QueryFunctionContext) => workspaceId ? readTaskPreviewStatus(
      () => api.getTaskOperationPreview(workspaceId, task.id, false, signal),
      client.getQueryData<TaskOperationPreview | null>(queryKey),
      (error) => error instanceof ApiError ? error.status : undefined,
    ) : null,
    refetchInterval: 3000,
    retry: false,
  })) });
  const candidates = running.flatMap((task, index): Candidate[] => {
    const read = reads[index];
    return read?.data && !read.isError ? [{ task, preview: read.data, title: task.issue_title ?? title }] : [];
  }).sort((left, right) => (right.task.started_at ?? right.task.created_at ?? "").localeCompare(left.task.started_at ?? left.task.created_at ?? "") || left.task.id.localeCompare(right.task.id));
  const signature = JSON.stringify(candidates);
  useLayoutEffect(() => {
    if (!register || !focused || !surface) return;
    register(owner, { owner, surface, candidates });
    return () => register(owner, null);
    // The serialized candidate list fully describes the rendered sources.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [register, focused, surface, owner, signature]);
}

export function useMobileChatTaskPreviews(workspaceId: string | null, sessionId: string | null, messages: readonly ChatMessage[], pending?: ChatPendingTask, title?: string | null) {
  const focused = useIsFocused();
  const references = useMemo(() => {
    const issues = new Map<string, string>();
    for (const message of messages) {
      if (message.role !== "user" || message.chat_session_id !== sessionId) continue;
      for (const reference of readSentDocumentReferences(message.content)) {
        if (reference.workspaceId === workspaceId && reference.resource.kind === "issue") issues.set(reference.resource.id, reference.label);
      }
    }
    return [...issues].slice(-16);
  }, [messages, sessionId, workspaceId]);
  const tasks = useQueries({ queries: (focused ? references : []).map(([issue]) => issueActiveTasksOptions(workspaceId, issue)) })
    .flatMap((query, index) => (query.data ?? []).map((task) => ({ ...task, issue_title: task.issue_title ?? references[index]?.[1] })));
  const own = pending?.task_id && pending.status === "running" ? [{ id: pending.task_id, status: pending.status, created_at: pending.created_at }] : [];
  useMobileTaskPreviews(workspaceId, sessionId ? `chat:${sessionId}` : null, [...own, ...tasks], title);
}

function MobilePreview({ accountId, workspaceId, candidate, next, onSwitch, onClose }: {
  readonly accountId: string; readonly workspaceId: string; readonly candidate: Candidate;
  readonly next?: string; readonly onSwitch: (id: string) => void; readonly onClose: () => void;
}) {
  const { t, i18n } = useT("common");
  const { t: issues } = useT("issues");
  const [expanded, setExpanded] = useState(false);
  const desktop = candidate.preview.kind === "desktop";
  const waiting = candidate.preview.kind === "device" && candidate.preview.waiting_for_device === true;
  const transcript = useQuery(runTranscriptMessagesOptions(desktop ? candidate.task.id : null));
  const read = useQuery({
    queryKey: ["task-operation-preview", workspaceId, accountId, candidate.task.id, candidate.preview.id, "frame"],
    queryFn: ({ signal }) => api.getTaskOperationPreview(workspaceId, candidate.task.id, true, signal),
    enabled: !desktop && !waiting,
    refetchInterval: 1200,
    retry: false,
    gcTime: 0,
  });
  const value = read.isError || !read.isFetchedAfterMount ? null : read.data;
  const frame = value && value.kind !== "desktop" && value.id === candidate.preview.id ? value.frame : undefined;
  const runningStep = (value?.kind === "web" || value?.kind === "device") && value.id === candidate.preview.id ? value.step : undefined;
  const label = candidate.title ?? t("task_preview.open");
  return <View className={`overflow-hidden rounded-xl border border-border bg-popover ${expanded ? "w-80 max-w-full" : "w-60"}`} accessibilityLabel={label}>
    <View className="flex-row items-center gap-1 px-2">
      <Text className="flex-1 text-sm font-medium" numberOfLines={1}>{label}</Text>
      <Button variant="ghost" size="icon" accessibilityLabel={t("task_preview.expand")} onPress={() => setExpanded(!expanded)}><Text>{expanded ? "–" : "+"}</Text></Button>
      <Button variant="ghost" size="icon" accessibilityLabel={t("task_preview.close")} onPress={onClose}><Text>×</Text></Button>
    </View>
    {candidate.preview.kind === "desktop"
      ? <>
          <TaskDesktopStream key={JSON.stringify([accountId, candidate.task.id, candidate.preview.source.generation])}
            disconnect={onClose} chatId={candidate.preview.chat_session_id} agentName={candidate.preview.agent_name} runtimeName={candidate.preview.runtime_name}
            accountId={accountId} taskId={candidate.task.id} binding={candidate.preview.source} label={label} />
          <Text className="px-2 py-2 text-sm text-muted-foreground">{t(`task_preview.${desktopPreviewStep(transcript.data) ?? "desktop"}`)}</Text>
        </>
      : <>
          {frame && <Image accessibilityLabel={label} resizeMode="contain" className="aspect-video w-full bg-muted" source={{ uri: `data:image/png;base64,${frame.png}` }} />}
          <Text className="px-2 py-2 text-sm text-muted-foreground">
            {waiting ? t("task_preview.waiting_for_device") : read.isError ? t("task_preview.unavailable") : runningStep
              ? t("task_preview.scenario_step", { index: runningStep.index, total: runningStep.total, action: runningStep.kind === "inspect" ? t("task_preview.inspecting") : issues(`runs.e2e_reports.step_kind.${runningStep.kind}`) })
              : t(`task_preview.${candidate.preview.kind}`)}
            {frame && ` · ${t("task_preview.screenshot_time", { time: new Intl.DateTimeFormat(i18n.resolvedLanguage, { hour: "numeric", minute: "2-digit", second: "2-digit" }).format(new Date(frame.captured_at)) })}`}
          </Text>
        </>}
    {next && <Button variant="ghost" size="sm" onPress={() => onSwitch(next)}><Text>{t("task_preview.switch_source")}</Text></Button>}
  </View>;
}
