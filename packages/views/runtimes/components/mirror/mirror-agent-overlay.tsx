"use client";

import { isImeComposing } from "@multica/core/utils";
import { useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { getApi } from "@multica/core/api";
import { chatKeys, chatExecutionScopeOptions } from "@multica/core/chat/queries";
import type { MirrorSourceDescriptor, VscreenScope } from "@multica/core/types";
import { useCurrentMember } from "@multica/core/permissions";
import { canAssignAgentToIssue } from "@multica/core/permissions/rules";
import { projectListOptions } from "@multica/core/projects/queries";
import { resolveChatExecutionScope, selectChatExecutionContext } from "@multica/core/chat/execution-scope";
import { dictationSeparator } from "@multica/core/voice/text";
import { ChatVoiceInput } from "../../../chat/components/chat-voice-input";
import { ChatVoiceDestination } from "../../../voice/voice-routing";
import { agentListOptions, squadListOptions } from "@multica/core/workspace/queries";
import { Button } from "@multica/ui/components/ui/button";
import { Loader2, Send } from "@multica/ui/icons";
import { useT } from "../../../i18n";
import { MirrorAgentRun, type MirrorAgentRunRef } from "./mirror-agent-run";

export function useMirrorAgentComposer({
  enabled,
  scope,
  binding,
  sourceLabel,
  runtimeLabel,
}: {
  readonly enabled: boolean;
  readonly scope: VscreenScope;
  readonly binding: MirrorSourceDescriptor | null;
  readonly sourceLabel: string;
  readonly runtimeLabel: string;
}) {
  const queryClient = useQueryClient();
  const agents = useQuery({
    ...agentListOptions(scope.workspaceId),
    enabled,
  });
  const { role } = useCurrentMember(scope.workspaceId);
  const eligibleAgents = (agents.data ?? []).filter(
    (agent) => !agent.archived_at && agent.runtime_id === scope.runtimeId && agent.runtime_bound !== false &&
      canAssignAgentToIssue(agent, { userId: scope.accountId, role }).allowed,
  );
  const [preferredAgent, setPreferredAgent] = useState("");
  const selectedAgent = preferredAgent
    ? eligibleAgents.find((agent) => agent.id === preferredAgent)?.id ?? ""
    : eligibleAgents.length === 1 ? eligibleAgents[0]!.id : "";
  const { workspaceId, accountId, runtimeId } = scope;
  const key = JSON.stringify([workspaceId, accountId, runtimeId, selectedAgent]);
  const [choice, setChoice] = useState<{ key: string; squadId: string | null; projectId: string | null }>();
  const selected = choice?.key === key ? choice : null;
  const active = enabled && !!selectedAgent;
  const projects = useQuery({ ...projectListOptions(workspaceId), enabled: active });
  const squads = useQuery({ ...squadListOptions(workspaceId), enabled: active });
  const execution = useQuery({ ...chatExecutionScopeOptions(workspaceId, accountId, selectedAgent), enabled: active });
  const loaded = active && execution.isSuccess && projects.isSuccess && squads.isSuccess;
  const available = resolveChatExecutionScope({
    projects: (projects.data ?? []).filter((project) => !project.archived_at),
    squads: (squads.data ?? []).filter((squad) => !squad.archived_at),
    scope: loaded ? execution.data : undefined, selectedSquadId: selected?.squadId ?? null,
  });
  const context = selectChatExecutionContext(available, {
    projectId: selected?.projectId, squadId: selected?.squadId, bound: false, loaded,
  });
  const { projectId, squadId } = context;
  const failed = active && (execution.isError || projects.isError || squads.isError);
  const [dictating, setDictating] = useState(false);
  const [instruction, setInstruction] = useState("");
  const [agentRuns, setAgentRuns] = useState<MirrorAgentRunRef[]>([]);
  const sendInstruction = useMutation({
    mutationFn: async ({ agentId, message, display, file, signal }: {
      file?: File | null; signal?: AbortSignal;
      agentId: string;
      message: string;
      display: MirrorSourceDescriptor;
    }) => {
      if (context.blocked || !enabled || agentId !== selectedAgent) throw new Error("Chat context changed");
      const expectedContext = { agent_id: agentId, project_id: projectId, squad_id: squadId, runtime_id: runtimeId };
      const session = await getApi().createChatSession({
        agent_id: agentId, project_id: projectId, squad_id: squadId,
        title: `${display.name.trim() || sourceLabel} · ${runtimeLabel}`,
      }, { workspaceId: scope.workspaceId });
      signal?.throwIfAborted();
      if (!session.id || session.workspace_id !== workspaceId || session.agent_id !== agentId ||
          (session.project_id ?? null) !== projectId || (session.squad_id ?? null) !== squadId) {
        throw new Error("Chat context changed");
      }
      const attachment = file ? await getApi().uploadFile(file, { chatSessionId: session.id }, signal) : null;
      signal?.throwIfAborted();
      const result = await getApi().sendChatMessage(
        session.id, message, attachment ? [attachment.id] : undefined, { workspace: { workspaceId }, expectedContext }, undefined, display,
      );
      return { sessionId: session.id, taskId: result.task_id, message };
    },
    onSuccess: (run) => {
      setAgentRuns((runs) => [...runs, run]);
      setInstruction((draft) => draft.trim() === run.message ? "" : draft);
      void queryClient.invalidateQueries({ queryKey: chatKeys.sessions(scope.workspaceId) });
      void queryClient.invalidateQueries({ queryKey: chatKeys.activeSessions(scope.workspaceId) });
    },
  });
  const instructionMessage = instruction.trim();
  const canSendInstruction = !!binding && !!selectedAgent && !!instructionMessage && !context.blocked && !dictating && !sendInstruction.isPending;
  const submitInstruction = () => {
    if (!canSendInstruction || !binding) return;
    sendInstruction.mutate({ agentId: selectedAgent, message: instructionMessage, display: binding });
  };

  return {
    runtimeId, voiceScope: JSON.stringify([key, binding?.source, binding?.generation, binding?.nativeEpoch, squadId, projectId]),
    dictating, setDictating, available, context, failed,
    retryScope: () => { void execution.refetch(); void projects.refetch(); void squads.refetch(); },
    pickProject: (value: string | null) => setChoice({ key, projectId: value, squadId }),
    pickSquad: (value: string | null) => setChoice({ key, projectId, squadId: value }),
    target: selectedAgent && binding && !context.blocked && !dictating ? {
      name: eligibleAgents.find(agent => agent.id === selectedAgent)?.name ?? selectedAgent,
      send: async (message: string, file: File | null, signal: AbortSignal) => {
        await sendInstruction.mutateAsync({ agentId: selectedAgent, message, file, signal, display: binding });
      },
    } : undefined,
    agentsLoaded: agents.isSuccess,
    eligibleAgents,
    selectedAgent,
    setPreferredAgent,
    instruction,
    setInstruction,
    agentRuns,
    canSendInstruction,
    canEditInstruction: !!binding && !!selectedAgent && enabled,
    sending: sendInstruction.isPending,
    sendFailed: sendInstruction.isError,
    submitInstruction,
  };
}

export function MirrorAgentOverlay({
  id,
  open = true,
  placement,
  composer,
}: {
  readonly id: string;
  readonly open?: boolean;
  readonly placement: "overlay" | "sidebar";
  readonly composer: ReturnType<typeof useMirrorAgentComposer>;
}) {
  const { t } = useT("runtimes");
  const { t: chat } = useT("chat");
  const field = useRef<HTMLTextAreaElement>(null);
  const sidebar = placement === "sidebar";
  const {
    agentRuns, agentsLoaded, eligibleAgents, selectedAgent, setPreferredAgent,
    instruction, setInstruction, canEditInstruction, canSendInstruction,
    sending, sendFailed, submitInstruction, available, context, dictating,
  } = composer;

  return (
    <section
      id={id}
      aria-label={t(($) => $.vscreen.ai_instructions)}
      hidden={!open}
      className={sidebar ? "flex h-full min-h-0 flex-col gap-2" : "ml-auto w-full min-w-0 max-w-80 space-y-1.5"}
    >
      {(agentRuns.length > 0 || sendFailed) && (
        <div
          role="log"
          aria-label={t(($) => $.vscreen.tab_ai)}
          tabIndex={0}
          className={`pointer-events-auto flex flex-col-reverse overflow-y-auto overscroll-contain rounded-md px-1 focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-[-2px] focus-visible:outline-ring ${sidebar ? "min-h-0 flex-1" : "max-h-[min(11rem,30cqh)]"}`}
        >
          <div className="flex shrink-0 flex-col items-end gap-2">
            {agentRuns.map((run) => <MirrorAgentRun key={run.sessionId} run={run} placement={placement} />)}
            {sendFailed && (
              <p role="alert" className="rounded-md bg-card px-2 py-1 text-caption text-destructive">
                {t(($) => $.vscreen.ai_failed)}
              </p>
            )}
          </div>
        </div>
      )}
      <div className="pointer-events-auto space-y-1 rounded-lg bg-card text-foreground">
      {selectedAgent && <div className="flex flex-wrap items-center gap-1 px-2 pt-1 text-caption">
        {composer.failed ? <Button variant="outline" size="sm" onClick={composer.retryScope}>
          {chat(($) => $.input.scope_retry)}
        </Button> : <>
          {available.availableSquads.length > 0 && <select aria-label={chat(($) => $.input.squad_context)}
            value={context.squadId ?? ""} disabled={sending || dictating}
            className="h-7 min-w-0 max-w-full rounded-md border bg-background px-1 text-caption"
            onChange={(event) => composer.pickSquad(event.target.value || null)}>
            <option value="" disabled>{chat(($) => $.input.squad_context)}</option>
            {available.availableSquads.map((squad) => <option key={squad.id} value={squad.id}>{squad.name}</option>)}
          </select>}
          {!available.needsSquad && (available.availableProjects.length > 0 || available.needsProject) &&
            <select aria-label={chat(($) => $.input.project_context)} value={context.projectId ?? ""}
              disabled={sending || dictating}
              className="h-7 min-w-0 max-w-full rounded-md border bg-background px-1 text-caption"
              onChange={(event) => composer.pickProject(event.target.value || null)}>
              <option value="" disabled={available.needsProject}>{available.needsProject
                ? chat(($) => $.input.project_context) : chat(($) => $.input.workspace_context)}</option>
              {available.availableProjects.map((project) => <option key={project.id} value={project.id}>{project.title}</option>)}
            </select>}
          {context.invalid && <span role="alert">{chat(($) => $.input.scope_changed)}</span>}
          {context.missing && <span role="status">{chat(($) => $.input.scope_required)}</span>}
        </>}
      </div>}
      <ChatVoiceDestination agentId={selectedAgent} agentRuntimeId={composer.runtimeId}
        sessionId={composer.voiceScope} hidden={!open || !canEditInstruction}>
      <form data-chat-composer
        className={`pointer-events-auto flex shrink-0 items-end gap-1 rounded-lg border bg-card p-1 text-foreground ${sidebar ? "mt-auto" : "shadow-floating"}`}
        onSubmit={(event) => {
          event.preventDefault();
          submitInstruction();
        }}
      >
        <textarea
          ref={field}
          readOnly={dictating || sending}
          value={instruction}
          onChange={(event) => setInstruction(event.target.value)}
          onKeyDown={(event) => {
            if (isImeComposing(event)) return;
            if (event.key !== "Enter" || event.shiftKey) return;
            event.preventDefault();
            event.currentTarget.form?.requestSubmit();
          }}
          aria-label={t(($) => $.vscreen.ai_message)}
          placeholder={agentsLoaded && eligibleAgents.length === 0
            ? t(($) => $.vscreen.no_agents)
            : t(($) => $.vscreen.ai_message_placeholder)}
          disabled={!canEditInstruction}
          rows={1}
          maxLength={8000}
          className="field-sizing-content max-h-20 min-h-7 min-w-0 flex-1 resize-none rounded-md border-0 bg-transparent px-2 py-1 text-caption text-foreground outline-ring placeholder:text-muted-foreground"
        />
        {open && canEditInstruction && <ChatVoiceInput agentId={composer.voiceScope}
          disabled={sending} onActiveChange={composer.setDictating} onBegin={() => {
            const node = field.current;
            if (!node) return null;
            const before = node.value.slice(0, node.selectionStart);
            const after = node.value.slice(node.selectionEnd);
            let spoken = "";
            return {
              update: (text) => { spoken = text; },
              finish: () => {
                const value = before + dictationSeparator(before, spoken) + spoken + dictationSeparator(spoken, after) + after;
                setInstruction(value.slice(0, node.maxLength));
                node.focus();
              },
              cancel: () => { node.focus(); },
            };
          }} />}
        {(eligibleAgents.length > 1 || (!selectedAgent && eligibleAgents.length > 0)) && (
          <select
            aria-label={t(($) => $.vscreen.ai_agent)}
            value={selectedAgent} disabled={dictating || sending}
            onChange={(event) => setPreferredAgent(event.target.value)}
            className="h-7 max-w-24 truncate rounded-md border bg-background px-1 text-caption"
          >
            {!selectedAgent && <option value="" disabled>{t(($) => $.vscreen.ai_agent)}</option>}
            {eligibleAgents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
          </select>
        )}
        <Button
          type="submit"
          size="icon-sm"
          variant="ghost"
          disabled={!canSendInstruction}
          aria-busy={sending}
          aria-label={t(($) => $.vscreen.send_instruction)}
          title={t(($) => $.vscreen.send_instruction)}
        >
          {sending
            ? <Loader2 className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
            : <Send aria-hidden="true" />}
        </Button>
      </form>
      </ChatVoiceDestination>
      </div>
    </section>
  );
}
