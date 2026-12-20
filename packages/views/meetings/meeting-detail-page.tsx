"use client";

import { useCallback, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@multica/ui/components/ui/button";
import { Input } from "@multica/ui/components/ui/input";
import { Textarea } from "@multica/ui/components/ui/textarea";
import { useWorkspaceId } from "@multica/core";
import { useAuthStore } from "@multica/core/auth";
import { useWorkspacePaths } from "@multica/core/paths";
import { meetingDetailOptions, meetingKeys } from "@multica/core/meetings/queries";
import {
  meetingDraft,
  meetingEditable,
  meetingFields,
  meetingPatch,
  type MeetingDraft,
} from "@multica/core/meetings/edit";
import {
  useArchiveMeeting,
  useCancelMeeting,
  useDownloadMeetingFile,
  useFinishMeeting,
  useUpdateMeeting,
} from "@multica/core/meetings/mutations";
import { runtimeListOptions } from "@multica/core/runtimes/queries";
import { runtimeDisplayLabel } from "@multica/core/runtimes";
import { projectListOptions } from "@multica/core/projects/queries";
import { useNavigation, useNavigationGuard } from "../navigation";
import { confirmNavigation } from "../platform/navigation-confirmation";
import { useLocale, useT } from "../i18n";

type Edit = { fields: MeetingDraft; version: string; projectId: string };

export function MeetingDetailPage({ meetingId }: { readonly meetingId: string }) {
  const workspace = useWorkspaceId();
  const accountId = useAuthStore((state) => state.user?.id);
  return (
    <MeetingRecord
      key={JSON.stringify([accountId, workspace, meetingId])}
      workspace={workspace}
      accountId={accountId}
      meetingId={meetingId}
    />
  );
}

function MeetingRecord({
  workspace,
  accountId,
  meetingId,
}: {
  workspace: string;
  accountId?: string;
  meetingId: string;
}) {
  const { t } = useT("chat");
  const { t: common } = useT("common");
  const locale = useLocale();
  const paths = useWorkspacePaths();
  const navigation = useNavigation();
  const client = useQueryClient();
  const detail = useQuery({
    ...meetingDetailOptions(workspace, meetingId),
    enabled: !!workspace && !!meetingId,
  });
  const runtimes = useQuery({ ...runtimeListOptions(workspace), enabled: !!workspace });
  const projects = useQuery({ ...projectListOptions(workspace), enabled: !!workspace });
  const update = useUpdateMeeting();
  const archive = useArchiveMeeting();
  const download = useDownloadMeetingFile();
  const finish = useFinishMeeting();
  const cancel = useCancelMeeting();
  const [draft, setDraft] = useState<Edit>();
  const [failed, setFailed] = useState(false);
  const busy = update.isPending || archive.isPending || finish.isPending || cancel.isPending;
  const guard = useCallback(
    () =>
      !busy &&
      (!draft ||
        confirmNavigation({
          message: t(($) => $.input.meeting_discard),
          cancelLabel: common(($) => $.cancel),
          confirmLabel: common(($) => $.confirm),
        })),
    [busy, draft, t, common],
  );
  useNavigationGuard(guard, !!draft || busy);
  const meeting = detail.data;
  if (detail.isLoading)
    return (
      <main className="flex flex-1 items-center justify-center p-6 text-body text-muted-foreground">
        {t(($) => $.input.meeting_finishing)}
      </main>
    );
  if (!meeting || (detail.isError && !draft))
    return (
      <main className="flex flex-1 flex-col items-center justify-center gap-3 p-6">
        <p role="alert">{t(($) => $.input.meeting_action_failed)}</p>
        <Button variant="outline" onClick={() => void detail.refetch()}>
          {t(($) => $.input.scope_retry)}
        </Button>
      </main>
    );

  const runtime = runtimes.data?.find((item) => item.id === meeting.runtime_id);
  const host = runtime
    ? runtimeDisplayLabel(runtime)
    : meeting.runtime_id || t(($) => $.input.meeting_on_device);
  const project = projects.data?.find((item) => item.id === meeting.project_id);
  const editable = meetingEditable(meeting);
  const recording = ["recording", "paused"].includes(meeting.status);
  const changed = !!draft && (detail.isError || draft.version !== meeting.updated_at);
  const fields = draft?.fields ?? meetingDraft(meeting);
  const labels: Record<keyof MeetingDraft, string> = {
    heading: t(($) => $.input.meeting_title),
    topic: t(($) => $.input.meeting_topic),
    summary: t(($) => $.input.meeting_summary),
    decisions: t(($) => $.input.meeting_decisions),
    action_items: t(($) => $.input.meeting_action_items),
    transcript: t(($) => $.input.meeting_transcript),
  };
  const action = async (kind: "finish" | "cancel" | "archive" | "save" | "download") => {
    if (busy || (kind === "cancel" && !window.confirm(t(($) => $.input.meeting_cancel)))) return;
    setFailed(false);
    try {
      const scope = { meetingId, workspace };
      if (kind === "download") {
        const content = await download.mutateAsync(scope);
        const url = URL.createObjectURL(new Blob([content], { type: "text/markdown;charset=utf-8" }));
        const link = document.createElement("a");
        link.href = url;
        link.download =
          (meeting.title || "meeting-record").replace(/[\\/:*?"<>|]/g, "_").slice(0, 80) + ".md";
        try {
          link.click();
        } finally {
          URL.revokeObjectURL(url);
        }
        return;
      }
      if (kind === "save" && draft) {
        await update.mutateAsync({
          ...scope,
          data: meetingPatch(meeting, draft.fields, draft.projectId, draft.version),
        });
        setDraft(undefined);
      } else if (kind === "archive") {
        await archive.mutateAsync({ ...scope, archived: !meeting.archived_at });
      } else if (kind === "finish") {
        await finish.mutateAsync(scope);
      } else if (kind === "cancel") {
        await cancel.mutateAsync(scope);
      }
    } catch {
      setFailed(true);
    } finally {
      if (kind !== "download") await client.invalidateQueries({ queryKey: meetingKeys.all(workspace) });
    }
  };

  return (
    <main className="min-h-0 flex-1 overflow-auto bg-muted/20 p-4 md:p-8">
      <article className="mx-auto max-w-4xl rounded-xl border border-border/70 bg-background shadow-surface">
        <header className="flex flex-wrap items-start justify-between gap-4 border-b p-6">
          <div className="min-w-0">
            <button
              type="button"
              className="mb-3 text-body text-muted-foreground underline"
              onClick={() => navigation.push(paths.meetings())}
            >
              {t(($) => $.input.meeting_back)}
            </button>
            <h1 className="break-words text-2xl font-semibold tracking-tight">
              {meeting.title || t(($) => $.input.meeting_page_title)}
            </h1>
            <p className="mt-2 text-body text-muted-foreground">
              {new Date(meeting.started_at).toLocaleString(locale)} ·{" "}
              {t(($) => $.input.meeting_runtime_value, { runtime: host })}
            </p>
            {project && (
              <p className="text-body text-muted-foreground">
                {t(($) => $.input.meeting_project_value, { project: project.title })}
              </p>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {draft ? (
              <>
                <Button size="sm" disabled={busy || changed} onClick={() => void action("save")}>
                  {t(($) => $.input.meeting_save)}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => {
                    setDraft(undefined);
                    setFailed(false);
                  }}
                >
                  {t(($) => $.input.meeting_cancel_edit)}
                </Button>
              </>
            ) : (
              <>
                {editable && (
                  <>
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={busy}
                      onClick={() => {
                        setFailed(false);
                        setDraft({
                          fields,
                          version: meeting.updated_at,
                          projectId: meeting.project_id ?? "",
                        });
                      }}
                    >
                      {t(($) => $.input.meeting_edit)}
                    </Button>
                    <Button size="sm" variant="ghost" disabled={busy} onClick={() => void action("archive")}>
                      {meeting.archived_at
                        ? t(($) => $.input.meeting_unarchive)
                        : t(($) => $.input.meeting_archive)}
                    </Button>
                  </>
                )}
                {meeting.status === "ready" && (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy || download.isPending}
                    onClick={() => void action("download")}
                  >
                    {t(($) => $.input.meeting_download)}
                  </Button>
                )}
                {recording && meeting.creator_id === accountId && (
                  <>
                    <Button
                      disabled={busy || !meeting.segments?.length}
                      size="sm"
                      onClick={() => void action("finish")}
                    >
                      {t(($) => $.input.meeting_stop)}
                    </Button>
                    <Button disabled={busy} variant="outline" size="sm" onClick={() => void action("cancel")}>
                      {t(($) => $.input.meeting_cancel)}
                    </Button>
                  </>
                )}
              </>
            )}
          </div>
        </header>
        <div className="space-y-5 p-6">
          {(failed || changed) && (
            <p role="alert" className="text-body text-destructive">
              {changed ? t(($) => $.input.meeting_changed) : t(($) => $.input.meeting_action_failed)}
            </p>
          )}
          {recording && (
            <p role="status" className="text-body text-muted-foreground">
              {t(($) => $.input.meeting_recording)}
            </p>
          )}
          {draft && (
            <label className="block space-y-2">
              <span className="text-body font-medium">{t(($) => $.input.meeting_project)}</span>
              <select
                className="block h-9 w-full rounded-md border bg-background px-2 text-body"
                value={draft.projectId}
                disabled={busy || !projects.isSuccess}
                onChange={(event) => setDraft({ ...draft, projectId: event.target.value })}
              >
                <option value="">{t(($) => $.input.meeting_project_none)}</option>
                {projects.data?.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.title}
                  </option>
                ))}
              </select>
            </label>
          )}
          {meetingFields.map((name) => {
            const field = fields[name];
            const list = name === "decisions" || name === "action_items";
            if (!draft)
              return name === "heading" || !field ? null : (
                <section key={name}>
                  <h2 className="text-title font-semibold">{labels[name]}</h2>
                  {list ? (
                    <ul className="mt-2 list-disc space-y-1 pl-5">
                      {meeting[name].map((item, index) => (
                        <li key={index} className="whitespace-pre-wrap break-words">
                          {item}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="mt-2 whitespace-pre-wrap break-words text-body leading-7">{field}</p>
                  )}
                </section>
              );
            const change = (value: string) => setDraft({ ...draft, fields: { ...fields, [name]: value } });
            return (
              <label key={name} className="block space-y-2">
                <span className="text-body font-medium">{labels[name]}</span>
                {list && (
                  <span className="ml-2 text-caption text-muted-foreground">
                    {t(($) => $.input.meeting_per_line)}
                  </span>
                )}
                {name === "heading" || name === "topic" ? (
                  <Input
                    disabled={busy}
                    value={field}
                    maxLength={name === "heading" ? 200 : 120}
                    onChange={(event) => change(event.target.value)}
                  />
                ) : (
                  <Textarea
                    disabled={busy}
                    rows={name === "transcript" ? 12 : 4}
                    value={field}
                    onChange={(event) => change(event.target.value)}
                  />
                )}
              </label>
            );
          })}
        </div>
      </article>
    </main>
  );
}
