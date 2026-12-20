"use client";
import { refetchChatSessionsAfterCommit } from "@multica/core/chat/session-list";
import { Checkbox } from "@multica/ui/components/ui/checkbox";
import { useCallback, useEffect, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { chatKeys } from "@multica/core/chat/queries";
import { api } from "@multica/core/api";
import { useWorkspaceId } from "@multica/core/hooks";
import { sameScopeBindings, type ScopeDraft } from "@multica/core/projects/coordination";
import type { Project, Agent, Squad } from "@multica/core/types";
import { Button } from "@multica/ui/components/ui/button";
import { useNavigationGuard } from "../../navigation";
import { confirmNavigation } from "../../platform/navigation-confirmation";
import { useT } from "../../i18n";

export function ProjectExecutionScope({
  project,
  agents,
  squads,
}: {
  project: Project;
  agents: Agent[];
  squads: Squad[];
}) {
  const { t } = useT("projects");
  const { t: common } = useT("common");
  const wsId = useWorkspaceId();
  const qc = useQueryClient();
  const key = ["project-execution-scope-bindings", wsId, project.id];
  const query = useQuery({ queryKey: key, queryFn: ({ signal }) => api.getProjectExecutionScopeBindings(project.id, signal) });
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [draft, setDraft] = useState<ScopeDraft | null>(null);
  const save = useMutation({
    mutationFn: (update: ScopeDraft) => api.updateProjectExecutionScopeBindings(project.id, update),
    onSuccess: async (result) => {
      await qc.cancelQueries({ queryKey: key });
      qc.setQueryData(key, result);
      void refetchChatSessionsAfterCommit(qc, chatKeys.executionScopes(wsId));
      setDraft(null);
    },
    onSettled: () => refetchChatSessionsAfterCommit(qc, key),
  });
  const conflict = !!(draft && query.data && !sameScopeBindings(draft.base, query.data));
  const guard = useCallback(
    () =>
      !save.isPending &&
      (!draft ||
        confirmNavigation({
          message: t(($) => $.detail.scope_unsaved),
          cancelLabel: common(($) => $.cancel),
          confirmLabel: common(($) => $.confirm),
        })),
    [common, draft, save.isPending, t],
  );
  useNavigationGuard(guard, !!draft || save.isPending);
  useEffect(() => {
    void refetchChatSessionsAfterCommit(qc, ["project-execution-scope-bindings", wsId, project.id]);
  }, [project.id, project.lead_id, project.lead_type, qc, wsId]);
  const value = draft?.value ?? query.data;
  const autoIds = project.lead_type === "agent" && project.lead_id ? [project.lead_id] : [];
  const change = (type: "agent_ids" | "squad_ids", id: string, checked: boolean) => {
    if (!value || !query.data || conflict || save.isPending) return;
    const next = {
      agent_ids: value.agent_ids,
      squad_ids: value.squad_ids,
      [type]: checked ? [...value[type], id] : value[type].filter((existing) => existing !== id),
    };
    setDraft(sameScopeBindings(next, query.data) ? null : { base: draft?.base ?? query.data, value: next });
    save.reset();
  };
  const explicitAgents = agents.filter(
    (a) => !a.archived_at && !autoIds.includes(a.id) && a.name.toLowerCase().includes(search.toLowerCase()),
  );
  const filteredSquads = squads.filter((s) => s.name.toLowerCase().includes(search.toLowerCase()));
  const sourceLabels: Record<string, string> = {
    project_lead: t(($) => $.detail.execution_scope_lead),
    explicit: t(($) => $.detail.execution_scope_explicit),
    squad_binding: t(($) => $.detail.scope_inherited),
    workspace_default: t(($) => $.detail.scope_workspace),
  };
  return (
    <section className="mt-4 rounded-md border p-3">
      <button
        type="button"
        className="flex w-full flex-wrap items-center justify-between gap-2 text-left text-caption"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="font-medium">{t(($) => $.detail.execution_scope)}</span>
        <span className="text-muted-foreground">
          {t(($) => $.detail.scope_summary, {
            auto: autoIds.length,
            agents: value?.agent_ids.length ?? 0,
            squads: value?.squad_ids.length ?? 0,
          })}{" "}
          {open ? "⌃" : "⌄"}
        </span>
      </button>
      {open && (
        <div className="mt-3 space-y-3">
          {query.isPending ? (
            <p role="status">{t(($) => $.detail.execution_scope_saving)}</p>
          ) : query.isError && !value ? (
            <div role="alert">
              {t(($) => $.detail.execution_scope_save_failed)}{" "}
              <Button size="sm" variant="outline" onClick={() => void query.refetch()}>
                {t(($) => $.detail.scope_retry)}
              </Button>
            </div>
          ) : (
            <>
              {autoIds.length > 0 && (
                <div>
                  <p className="text-caption font-medium">{t(($) => $.detail.execution_scope_auto)}</p>
                  {autoIds.map((id) => (
                    <label key={id} className="mt-1 flex items-center gap-2 text-caption">
                      <Checkbox checked disabled />
                      {agents.find((a) => a.id === id)?.name ?? id}
                      <span className="text-muted-foreground">{t(($) => $.detail.execution_scope_lead)}</span>
                    </label>
                  ))}
                </div>
              )}
              <label className="block text-caption">
                {t(($) => $.detail.scope_search)}
                <input
                  type="search"
                  className="mt-1 h-8 w-full rounded-md border bg-background px-2"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </label>
              <fieldset disabled={save.isPending || conflict} className="max-h-64 space-y-1 overflow-y-auto">
                <legend className="mb-1 text-caption font-medium">
                  {t(($) => $.detail.execution_scope_explicit)}
                </legend>
                {explicitAgents.map((a) => (
                  <label key={a.id} className="flex items-center gap-2 text-caption">
                    <Checkbox
                      checked={value?.agent_ids.includes(a.id) ?? false}
                      onCheckedChange={(checked) => change("agent_ids", a.id, checked)}
                    />
                    {a.name}
                  </label>
                ))}
                {filteredSquads.map((s) => (
                  <label key={s.id} className="flex items-center gap-2 text-caption">
                    <Checkbox
                      checked={value?.squad_ids.includes(s.id) ?? false}
                      onCheckedChange={(checked) => change("squad_ids", s.id, checked)}
                    />
                    {s.name}
                  </label>
                ))}
              </fieldset>
              <details>
                <summary className="cursor-pointer text-caption">
                  {t(($) => $.detail.scope_effective, { count: query.data?.effective_agent_ids?.length ?? 0 })}
                </summary>
                <ul className="mt-2 space-y-1 text-caption">
                  {(query.data?.sources ?? []).map((source, index) => (
                    <li key={source.agent_id + source.source + index}>
                      {agents.find((a) => a.id === source.agent_id)?.name ?? source.agent_id} ·{" "}
                      {sourceLabels[source.source] ?? source.source}
                      {source.squad_id
                        ? " · " + (squads.find((s) => s.id === source.squad_id)?.name ?? source.squad_id)
                        : ""}
                    </li>
                  ))}
                </ul>
                {draft && (
                  <p className="mt-1 text-caption text-muted-foreground">
                    {t(($) => $.detail.scope_effective_saved)}
                  </p>
                )}
              </details>
              {(save.isError || conflict) && (
                <p role="alert" className="text-caption text-destructive">
                  {conflict ? t(($) => $.detail.scope_conflict) : t(($) => $.detail.scope_save_preserved)}
                </p>
              )}
              <div className="flex gap-2">
                <Button
                  size="sm"
                  disabled={!draft || save.isPending || conflict}
                  aria-busy={save.isPending}
                  onClick={() => {
                    if (draft) save.mutate(draft);
                  }}
                >
                  {save.isPending
                    ? t(($) => $.detail.execution_scope_saving)
                    : t(($) => $.detail.execution_scope_save)}
                </Button>
                {draft && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={save.isPending}
                    onClick={() => {
                      setDraft(null);
                      save.reset();
                    }}
                  >
                    {t(($) => $.detail.execution_scope_cancel)}
                  </Button>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </section>
  );
}
