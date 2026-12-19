"use client";

import { isImeComposing } from "@multica/core/utils";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { getApi } from "@multica/core/api";
import { chatKeys } from "@multica/core/chat/queries";
import type { MirrorSourceDescriptor, VscreenScope } from "@multica/core/types";
import { agentListOptions } from "@multica/core/workspace/queries";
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
  const eligibleAgents = (agents.data ?? []).filter(
    (agent) => !agent.archived_at && agent.runtime_id === scope.runtimeId && agent.runtime_bound !== false,
  );
  const [preferredAgent, setPreferredAgent] = useState("");
  const selectedAgent = eligibleAgents.find((agent) => agent.id === preferredAgent)?.id
    ?? eligibleAgents[0]?.id ?? "";
  const [instruction, setInstruction] = useState("");
  const [agentRuns, setAgentRuns] = useState<MirrorAgentRunRef[]>([]);
  const sendInstruction = useMutation({
    mutationFn: async ({ agentId, message, display, file, signal }: {
      file?: File | null; signal?: AbortSignal;
      agentId: string;
      message: string;
      display: MirrorSourceDescriptor;
    }) => {
      const session = await getApi().createChatSession({
        agent_id: agentId,
        title: `${display.name.trim() || sourceLabel} · ${runtimeLabel}`,
      }, { workspaceId: scope.workspaceId });
      const attachment = file ? await getApi().uploadFile(file, { chatSessionId: session.id }, signal) : null;
      signal?.throwIfAborted();
      const result = await getApi().sendChatMessage(
        session.id, message, attachment ? [attachment.id] : undefined, undefined, undefined, display,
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
  const canSendInstruction = !!binding && !!selectedAgent && !!instructionMessage && !sendInstruction.isPending;
  const submitInstruction = () => {
    if (!canSendInstruction || !binding) return;
    sendInstruction.mutate({ agentId: selectedAgent, message: instructionMessage, display: binding });
  };

  return {
    target: selectedAgent && binding ? {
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
    canEditInstruction: !!binding && !!selectedAgent,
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
  const sidebar = placement === "sidebar";
  const {
    agentRuns, agentsLoaded, eligibleAgents, selectedAgent, setPreferredAgent,
    instruction, setInstruction, canEditInstruction, canSendInstruction,
    sending, sendFailed, submitInstruction,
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
      <form
        className={`pointer-events-auto flex shrink-0 items-end gap-1 rounded-lg border bg-card p-1 text-foreground ${sidebar ? "mt-auto" : "shadow-floating"}`}
        onSubmit={(event) => {
          event.preventDefault();
          submitInstruction();
        }}
      >
        <textarea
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
        {eligibleAgents.length > 1 && (
          <select
            aria-label={t(($) => $.vscreen.ai_agent)}
            value={selectedAgent}
            onChange={(event) => setPreferredAgent(event.target.value)}
            className="h-7 max-w-24 truncate rounded-md border bg-background px-1 text-caption"
          >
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
    </section>
  );
}
