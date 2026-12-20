"use client";

import React, { useMemo, useState } from "react";
import { Plus } from "@multica/ui/icons";
import { Button } from "@multica/ui/components/ui/button";
import { IconButton } from "@multica/ui/components/common/icon-button";
import { Tooltip, TooltipTrigger, TooltipContent } from "@multica/ui/components/ui/tooltip";
import { ActorAvatar } from "../../common/actor-avatar";
import {
  PickerEmpty,
  PickerItem,
  PickerSection,
  PropertyPicker,
} from "../../issues/components/pickers/property-picker";
import { matchesPinyin } from "../../editor/extensions/pinyin-match";
import type { Agent, Project, Squad } from "@multica/core/types";
import { useQuery } from "@tanstack/react-query";
import { chatExecutionScopeOptions } from "@multica/core/chat/queries";
import { useGroupAgentChecks } from "./use-group-agent-checks";
import { resolveChatExecutionScope, selectChatExecutionContext } from "@multica/core/chat/execution-scope";
import { isAgentRuntimeBound } from "@multica/core/agents";
import { toast } from "sonner";
import { useT } from "../../i18n";
import { Input } from "@multica/ui/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@multica/ui/components/ui/dialog";

export type GroupContextChoice = { projectId: string | null; squadId: string | null };
type GroupCatalog = {
  workspaceId: string;
  projects: Project[];
  squads: Squad[];
  loaded: boolean;
  failed: boolean;
  retry: () => void;
  currentAgentId?: string;
  current: GroupContextChoice;
};

/**
 * Agent picker: a searchable, grouped (My agents / Others) list of agents in a
 * PropertyPicker. The caller supplies the trigger. `currentAgentId` marks one
 * agent with a check — omit it (as "new chat" does) when there is no current
 * selection to highlight.
 */
export function AgentPicker({
  agents,
  userId,
  currentAgentId,
  onSelect,
  onSelectMany,
  groupCatalog,
  multiSelect = false,
  trigger,
  triggerRender,
  tooltip,
  side = "bottom",
  align = "start",
}: {
  agents: Agent[];
  userId: string | undefined;
  currentAgentId?: string;
  onSelect: (agent: Agent) => void;
  onSelectMany?: (
    agents: Agent[],
    title: string | undefined,
    context: GroupContextChoice,
  ) => Promise<boolean>;
  groupCatalog?: GroupCatalog;
  multiSelect?: boolean;
  trigger: React.ReactNode;
  triggerRender: React.ReactElement;
  tooltip?: React.ReactNode;
  side?: "top" | "bottom";
  align?: "start" | "center" | "end";
}) {
  const { t } = useT("chat");
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [groupTitle, setGroupTitle] = useState("");
  const [creating, setCreating] = useState(false);
  const { mine, others } = useMemo(() => {
    const mine: Agent[] = [];
    const others: Agent[] = [];
    for (const a of agents) {
      if (a.owner_id === userId) mine.push(a);
      else others.push(a);
    }
    return { mine, others };
  }, [agents, userId]);

  const query = filter.trim().toLowerCase();
  const matches = (name: string) =>
    !query || name.toLowerCase().includes(query) || matchesPinyin(name, query);
  const filteredMine = mine.filter((agent) => matches(agent.name));
  const filteredOthers = others.filter((agent) => matches(agent.name));

  const handlePick = (agent: Agent) => {
    if (multiSelect) {
      if (creating) return;
      setSelectedIds((ids) =>
        ids.includes(agent.id) ? ids.filter((id) => id !== agent.id) : [...ids, agent.id],
      );
      return;
    }
    onSelect(agent);
    setOpen(false);
  };

  // Never promote a different lead when a selected agent disappears.
  const selected = selectedIds
    .map((id) => agents.find((agent) => agent.id === id))
    .filter((agent): agent is Agent => !!agent && isAgentRuntimeBound(agent));
  const lead = selected[0];
  const stale = selected.length !== selectedIds.length;
  const handleCreateGroup = async (choice: GroupContextChoice) => {
    if (creating || stale || selected.length < 2 || !onSelectMany) return;
    setCreating(true);
    try {
      if (!(await onSelectMany(selected, groupTitle.trim() || undefined, choice))) return;
      setSelectedIds([]);
      setGroupTitle("");
      setFilter("");
      setOpen(false);
    } finally {
      setCreating(false);
    }
  };

  if (multiSelect) {
    return (
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!creating) setOpen(next);
        }}
      >
        <DialogTrigger render={triggerRender}>{trigger}</DialogTrigger>
        <DialogContent className="max-h-[90%] max-w-md overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{t(($) => $.window.create_group)}</DialogTitle>
            <DialogDescription>{t(($) => $.window.new_group_chat_tooltip)}</DialogDescription>
          </DialogHeader>
          <Input
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            placeholder={t(($) => $.window.agent_filter_placeholder)}
            aria-label={t(($) => $.window.agent_filter_placeholder)}
          />
          <div className="max-h-72 space-y-1 overflow-y-auto">
            {filteredMine.length === 0 && filteredOthers.length === 0 ? (
              <PickerEmpty />
            ) : (
              <>
                {filteredMine.length > 0 && (
                  <PickerSection label={t(($) => $.window.my_agents)}>
                    {filteredMine.map((agent) => (
                      <AgentPickerItem
                        key={agent.id}
                        agent={agent}
                        isCurrent={selectedIds.includes(agent.id)}
                        onSelect={handlePick}
                      />
                    ))}
                  </PickerSection>
                )}
                {filteredOthers.length > 0 && (
                  <PickerSection label={t(($) => $.window.others)}>
                    {filteredOthers.map((agent) => (
                      <AgentPickerItem
                        key={agent.id}
                        agent={agent}
                        isCurrent={selectedIds.includes(agent.id)}
                        onSelect={handlePick}
                      />
                    ))}
                  </PickerSection>
                )}
              </>
            )}
          </div>
          <Input
            disabled={creating}
            value={groupTitle}
            onChange={(event) => setGroupTitle(event.target.value)}
            placeholder={t(($) => $.window.group_title_placeholder)}
            aria-label={t(($) => $.window.group_title_placeholder)}
          />
          {stale ? (
            <div role="alert" className="flex items-center gap-2 text-body text-warning">
              {t(($) => $.input.scope_changed)}
              <Button type="button" size="sm" variant="outline" onClick={() => setSelectedIds([])}>
                {t(($) => $.input.scope_retry)}
              </Button>
            </div>
          ) : lead && groupCatalog && userId ? (
            <GroupScopeFields
              key={JSON.stringify([groupCatalog.workspaceId, userId, lead.id])}
              catalog={groupCatalog}
              accountId={userId}
              lead={lead}
              invited={selected.slice(1)}
              busy={creating}
              create={handleCreateGroup}
            />
          ) : (
            <DialogFooter>
              <Button type="button" disabled>
                {t(($) => $.window.create_group)}
              </Button>
            </DialogFooter>
          )}
        </DialogContent>
      </Dialog>
    );
  }

  return (
    <PropertyPicker
      open={open}
      onOpenChange={setOpen}
      width="w-64"
      align={align}
      side={side}
      searchable
      searchPlaceholder={t(($) => $.window.agent_filter_placeholder)}
      onSearchChange={setFilter}
      triggerRender={triggerRender}
      trigger={trigger}
      tooltip={tooltip}
    >
      {filteredMine.length === 0 && filteredOthers.length === 0 ? (
        <PickerEmpty />
      ) : (
        <>
          {filteredMine.length > 0 && (
            <PickerSection label={t(($) => $.window.my_agents)}>
              {filteredMine.map((agent) => (
                <AgentPickerItem
                  key={agent.id}
                  agent={agent}
                  isCurrent={agent.id === currentAgentId || selectedIds.includes(agent.id)}
                  onSelect={handlePick}
                />
              ))}
            </PickerSection>
          )}
          {filteredOthers.length > 0 && (
            <PickerSection label={t(($) => $.window.others)}>
              {filteredOthers.map((agent) => (
                <AgentPickerItem
                  key={agent.id}
                  agent={agent}
                  isCurrent={agent.id === currentAgentId || selectedIds.includes(agent.id)}
                  onSelect={handlePick}
                />
              ))}
            </PickerSection>
          )}
        </>
      )}
    </PropertyPicker>
  );
}

function GroupScopeFields({
  catalog,
  accountId,
  lead,
  invited,
  busy,
  create,
}: {
  catalog: GroupCatalog;
  accountId: string;
  lead: Agent;
  invited: Agent[];
  busy: boolean;
  create: (choice: GroupContextChoice) => Promise<void>;
}) {
  const { t } = useT("chat");
  const [choice, setChoice] = useState<GroupContextChoice>(() =>
    catalog.currentAgentId === lead.id ? catalog.current : { projectId: null, squadId: null },
  );
  const query = useQuery(chatExecutionScopeOptions(catalog.workspaceId, accountId, lead.id));
  const loaded = query.isSuccess && catalog.loaded;
  const scope = resolveChatExecutionScope({
    projects: catalog.projects,
    squads: catalog.squads,
    scope: loaded ? query.data : undefined,
    selectedSquadId: choice.squadId,
  });
  const selection = selectChatExecutionContext(scope, { ...choice, bound: false, loaded });
  const { projectId, squadId } = selection;
  const checks = useGroupAgentChecks(catalog.workspaceId, accountId, invited, selection);
  const { unavailable } = checks;
  const failed = catalog.failed || query.isError || checks.failed;
  const selectClass = "h-9 min-w-0 rounded-md border border-input bg-background px-2 text-body";
  return (
    <>
      <p className="text-caption text-muted-foreground">
        {t(($) => $.group.lead_agent)} · {lead.name}
      </p>
      {failed ? (
        <div role="alert" className="flex items-center gap-2 text-body text-warning">
          {t(($) => $.input.scope_unavailable)}
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => {
              catalog.retry();
              checks.retry();
              void query.refetch();
            }}
          >
            {t(($) => $.input.scope_retry)}
          </Button>
        </div>
      ) : (
        loaded && (
          <>
            {scope.availableSquads.length > 0 && (
              <label className="flex flex-col gap-1 text-caption">
                {t(($) => $.input.squad_context)}
                <select
                  disabled={busy}
                  className={selectClass}
                  value={squadId ?? ""}
                  onChange={(event) => setChoice({ squadId: event.target.value || null, projectId: null })}
                >
                  <option disabled value="">
                    {t(($) => $.input.squad_context)}
                  </option>
                  {scope.availableSquads.map((squad) => (
                    <option key={squad.id} value={squad.id}>
                      {squad.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {!scope.needsSquad && (scope.needsProject || scope.availableProjects.length > 0) && (
              <label className="flex flex-col gap-1 text-caption">
                {t(($) => $.input.project_context)}
                <select
                  disabled={busy}
                  className={selectClass}
                  value={projectId ?? ""}
                  onChange={(event) => setChoice({ squadId, projectId: event.target.value || null })}
                >
                  <option value="" disabled={scope.needsProject}>
                    {scope.needsProject
                      ? t(($) => $.input.project_context)
                      : t(($) => $.input.workspace_context)}
                  </option>
                  {scope.availableProjects.map((project) => (
                    <option key={project.id} value={project.id}>
                      {project.title}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {selection.invalid ? (
              <div className="flex items-center gap-2 text-caption text-warning" role="alert">
                {t(($) => $.input.scope_changed)}
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => setChoice({ squadId: null, projectId: null })}
                >
                  {t(($) => $.input.scope_retry)}
                </Button>
              </div>
            ) : (
              selection.missing && (
                <p className="text-caption text-muted-foreground">{t(($) => $.input.scope_required)}</p>
              )
            )}
          </>
        )
      )}
      {unavailable.length > 0 && !failed && !selection.blocked && (
        <p role="alert" className="text-caption text-warning">
          {t(($) => checks.requiresProject ? $.group.project_required : $.group.out_of_scope, {
            names: unavailable.map((agent) => agent.name).join(", "),
          })}
        </p>
      )}
      <DialogFooter>
        <Button
          type="button"
          className="w-full"
          disabled={!invited.length || busy || failed || selection.blocked || checks.blocked}
          onClick={() => void create({ projectId, squadId })}
        >
          {t(($) => $.window.create_group)} ({invited.length + 1})
        </Button>
      </DialogFooter>
    </>
  );
}

function AgentPickerItem({
  agent,
  isCurrent,
  onSelect,
}: {
  agent: Agent;
  isCurrent: boolean;
  onSelect: (agent: Agent) => void;
}) {
  const { t } = useT("chat");
  const runtimeBound = isAgentRuntimeBound(agent);
  return (
    <PickerItem
      selected={isCurrent}
      disabled={!runtimeBound}
      tooltip={runtimeBound ? undefined : t(($) => $.window.agent_needs_runtime_hint)}
      onClick={() => onSelect(agent)}
    >
      <ActorAvatar actorType="agent" actorId={agent.id} size="md" enableHoverCard showStatusDot />
      <span className="truncate flex-1">{agent.name}</span>
      {!runtimeBound && (
        <span className="shrink-0 text-micro text-warning">{t(($) => $.window.agent_needs_runtime)}</span>
      )}
    </PickerItem>
  );
}

/**
 * "New chat" ⊕ button. Per the Chat V2 design, starting a new chat is where the
 * agent is chosen — so this opens an AgentPicker and reports the pick via
 * `onStart`. No agent is pre-checked: a new chat has no "current" agent yet.
 * Shortcuts: with a single available agent it starts immediately (no point
 * showing a one-item menu); with none it still fires `onStart(null)` so the
 * surface shows its no-agent empty state.
 */
export function NewChatButton({
  agents,
  userId,
  onStart,
  side = "bottom",
}: {
  agents: Agent[];
  userId: string | undefined;
  onStart: (agent: Agent | null) => void;
  side?: "top" | "bottom";
}) {
  const { t } = useT("chat");
  const label = t(($) => $.window.new_chat_tooltip);

  if (agents.length <= 1) {
    const only = agents[0] ?? null;
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant="ghost"
              size="icon-sm"
              className="text-muted-foreground"
              aria-label={label}
              onClick={() => {
                if (only && !isAgentRuntimeBound(only)) {
                  toast.error(t(($) => $.input.runtime_required_toast));
                  return;
                }
                onStart(only);
              }}
            />
          }
        >
          <Plus />
        </TooltipTrigger>
        <TooltipContent side={side === "top" ? "top" : "bottom"}>{label}</TooltipContent>
      </Tooltip>
    );
  }

  return (
    <AgentPicker
      agents={agents}
      userId={userId}
      onSelect={(agent) => onStart(agent)}
      side={side}
      align="start"
      triggerRender={
        <IconButton
          variant="ghost"
          size="icon-sm"
          className="text-muted-foreground"
          label={label}
          tooltipSide={side === "top" ? "top" : "bottom"}
        />
      }
      trigger={<Plus />}
    />
  );
}
