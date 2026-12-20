import { z } from "zod";
import type { Project, Squad } from "../types";

export const ChatExecutionScopeSchema = z.object({
  project_ids: z.array(z.string().min(1)),
  squads: z.array(z.object({ id: z.string().min(1), project_ids: z.array(z.string().min(1)).nullable() })),
  requires_project: z.boolean(),
});
export type ChatExecutionScope = z.infer<typeof ChatExecutionScopeSchema>;
export type ChatSendContext = {
  agent_id: string;
  project_id: string | null;
  squad_id: string | null;
  runtime_id?: string | null;
};

/** Projections use the complete server scope. Previews are display-only. */
export function resolveChatExecutionScope({
  projects,
  squads,
  scope,
  selectedSquadId,
  bound = false,
}: {
  projects: Project[];
  squads: Squad[];
  scope: ChatExecutionScope | undefined;
  selectedSquadId: string | null;
  bound?: boolean;
}) {
  const bySquad = new Map(scope?.squads.map((entry) => [entry.id, entry]));
  const availableSquads = squads.filter((item) => bySquad.has(item.id));
  const selected = selectedSquadId ? bySquad.get(selectedSquadId) : undefined;
  const inferred = !bound && !selectedSquadId && bySquad.size === 1 ? availableSquads[0]?.id : undefined;
  const active = selected ?? (inferred ? bySquad.get(inferred) : undefined);
  const allowed = new Set(scope?.project_ids);
  const additional = active?.project_ids ? new Set(active.project_ids) : null;
  const availableProjects = projects.filter(
    (project) => allowed.has(project.id) && (!additional || additional.has(project.id)),
  );
  const needsSquad = !bound && bySquad.size > 0 && !active;
  const needsProject = !!scope?.requires_project || !!additional;
  return {
    availableProjects,
    availableSquads,
    defaultSquadId: active?.id ?? null,
    defaultProjectId:
      !bound && needsProject && !needsSquad && availableProjects.length === 1 ? availableProjects[0]!.id : null,
    workspaceScopeAllowed: !!scope && !needsProject && bySquad.size === 0,
    needsProject,
    needsSquad,
  };
}

/** Never reinterpret a bound null or silently replace a no-longer-visible choice. */
export function selectChatExecutionContext(
  result: ReturnType<typeof resolveChatExecutionScope>,
  chosen: { projectId?: string | null; squadId?: string | null; bound: boolean; loaded: boolean },
) {
  const { bound, loaded } = chosen;
  const projectId = chosen.projectId ?? (bound ? null : result.defaultProjectId);
  const squadId = chosen.squadId ?? (bound ? null : result.defaultSquadId);
  const selectedProject = result.availableProjects.find((project) => project.id === projectId);
  const selectedSquad = result.availableSquads.find((squad) => squad.id === squadId);
  const invalid = loaded && ((!!projectId && !selectedProject) || (!!squadId && !selectedSquad));
  const missing = (!bound && result.needsSquad) || (result.needsProject && !projectId);
  return {
    projectId,
    squadId,
    selectedProject,
    selectedSquad,
    invalid,
    missing,
    blocked: !loaded || invalid || missing,
  };
}

/** Check an invited agent against the lead's chosen context. This does not
 * change the lead or infer a different project for a specialist. */
export function canJoinChatContext(
  scope: ChatExecutionScope,
  context: { projectId?: string | null; squadId?: string | null },
) {
  const { projectId, squadId } = context;
  if (!projectId && scope.requires_project) return false;
  if (projectId && !scope.project_ids.includes(projectId)) return false;
  if (!squadId) return true;
  const membership = scope.squads.find((entry) => entry.id === squadId);
  return (
    !!membership &&
    (membership.project_ids === null || (!!projectId && membership.project_ids.includes(projectId)))
  );
}
