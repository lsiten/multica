"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "@multica/core/api";
import { useCurrentWorkspace } from "@multica/core/paths";
import { useLocale, useT } from "../../i18n";

export function RunE2EReports({ taskId }: { readonly taskId: string }) {
  const workspace = useCurrentWorkspace();
  const { t } = useT("settings");
  const { t: common } = useT("common");
  const locale = useLocale();
  const [open, setOpen] = useState(false);
  const workspaceId = workspace?.id ?? "";
  const reports = useQuery({
    queryKey: ["workspaces", workspaceId, "tasks", taskId, "e2e-reports"],
    queryFn: ({ signal }) => api.listE2EReports(workspaceId, taskId, signal),
    enabled: open && workspaceId !== "",
    retry: false,
  });
  if (!workspaceId) return null;

  return <details className="min-w-0 border-t pt-2 md:col-span-2" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary className="cursor-pointer font-medium">{t(($) => $.sandbox_testing.reports)}</summary>
    {open && <div className="mt-2 space-y-2">
      {reports.isPending && <p role="status">{common(($) => $.loading)}</p>}
      {reports.isError && <p role="alert">{reports.error.message}</p>}
      {reports.data?.length === 0 && <p className="text-muted-foreground">{t(($) => $.sandbox_testing.no_reports)}</p>}
      {reports.data?.map((report) => <ReportDetails key={report.id} workspaceId={workspaceId} taskId={taskId} reportId={report.id}
        label={`${t(($) => $.sandbox_testing.report_status[report.status])} · ${new Date(report.created_at).toLocaleString(locale)}`} error={report.error} />)}
    </div>}
  </details>;
}

function ReportDetails({ workspaceId, taskId, reportId, label, error }: {
  readonly workspaceId: string;
  readonly taskId: string;
  readonly reportId: string;
  readonly label: string;
  readonly error?: string;
}) {
  const { t } = useT("settings");
  const { t: common } = useT("common");
  const locale = useLocale();
  const [open, setOpen] = useState(false);
  const report = useQuery({
    queryKey: ["workspaces", workspaceId, "tasks", taskId, "e2e-reports", reportId],
    queryFn: ({ signal }) => api.getE2EReport(workspaceId, taskId, reportId, signal),
    enabled: open,
    retry: false,
  });
  const result = report.data?.result;
  return <details className="rounded-md border px-2 py-1" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary className="cursor-pointer">{label}</summary>
    {open && <div className="mt-2 space-y-2">
      {error && <p className="break-words text-destructive">{error}</p>}
      {report.isPending && <p role="status">{common(($) => $.loading)}</p>}
      {report.isError && <p role="alert">{report.error.message}</p>}
      {!!result?.steps?.length && <ol aria-label={t(($) => $.sandbox_testing.report_steps)} className="list-decimal space-y-1 pl-5">
        {result.steps.map((step, index) => <li key={index} className={step.status === "failed" ? "break-words text-destructive" : "break-words"}>
          {t(($) => $.sandbox_testing.step_kind[step.kind])}{step.target && ` · ${step.target}`} · {t(($) => $.sandbox_testing.report_status[step.status])}
          {step.status !== "skipped" && ` · ${new Intl.NumberFormat(locale, { style: "unit", unit: "second", maximumFractionDigits: 2 }).format(step.duration_ms / 1000)}`}
        </li>)}
      </ol>}
      {result?.output && <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words">{result.output}</pre>}
      {result?.screenshot && <img className="max-h-80 max-w-full rounded-sm border object-contain" src={`data:image/png;base64,${result.screenshot}`}
        alt={t(($) => $.sandbox_testing.report_screenshot)} />}
      {result?.report != null && <details>
        <summary className="cursor-pointer">JSON</summary>
        <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words">{JSON.stringify(result.report, null, 2)}</pre>
      </details>}
    </div>}
  </details>;
}
