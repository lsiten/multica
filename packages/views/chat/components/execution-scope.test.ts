// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { Agent, Project, Squad } from "@multica/core/types";
import { resolveChatExecutionScope } from "@multica/core/chat/execution-scope";

const agent = { id: "agent-1" } as Agent;
const project = (id: string, leadId: string | null = null): Project => ({
  id,
  workspace_id: "ws-1",
  title: id,
  description: null,
  icon: null,
  status: "planned",
  priority: "none",
  lead_type: leadId ? "agent" : null,
  lead_id: leadId,
  start_date: null,
  due_date: null,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
  issue_count: 0,
  done_count: 0,
  resource_count: 0,
});
const squad = (id: string, leaderId = "agent-2", memberIds: string[] = []): Squad => ({
  id,
  workspace_id: "ws-1",
  name: id,
  description: "",
  instructions: "",
  avatar_url: null,
  leader_id: leaderId,
  creator_id: "member-1",
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
  archived_at: null,
  archived_by: null,
  member_preview: memberIds.map((member_id) => ({ member_id, member_type: "agent", role: "member" })),
});

describe("resolveChatExecutionScope", () => {
  it("includes a fourth member outside the squad preview and excludes unrelated projects", () => {
    const group = { ...squad("s", "lead", ["lead", "second", "third"]), member_count: 4 };
    const scope = resolveChatExecutionScope({
      projects: [project("p"), project("else")],
      squads: [group],
      scope: { requires_project: true, project_ids: ["p"], squads: [{ id: "s", project_ids: ["p"] }] },
      selectedSquadId: null,
    });
    expect(scope.availableSquads).toEqual([group]);
    expect(scope.availableProjects.map((entry) => entry.id)).toEqual(["p"]);
    expect(scope.defaultProjectId).toBe("p");
    expect(scope.defaultSquadId).toBe("s");
    expect(scope.workspaceScopeAllowed).toBe(false);
  });

  it("does not select an arbitrary squad when the agent belongs to two", () => {
    const options = {
      projects: [project("p"), project("q")],
      squads: [squad("a", agent.id), squad("b", agent.id)],
      scope: {
        requires_project: true, project_ids: ["p", "q"],
        squads: [{ id: "a", project_ids: ["p"] }, { id: "b", project_ids: ["q"] }],
      },
    };
    const scope = resolveChatExecutionScope({ ...options, selectedSquadId: null });
    expect(scope.defaultSquadId).toBeNull();
    expect(scope.defaultProjectId).toBeNull();
    expect(scope.needsSquad).toBe(true);
    const selected = resolveChatExecutionScope({ ...options, selectedSquadId: "b" });
    expect(selected.availableProjects).toEqual([options.projects[1]]);
    expect(selected.defaultSquadId).toBe("b");
  });

  it("keeps an agent without a narrower relation workspace-scoped", () => {
    const projects = [project("p"), project("q")];
    const options = { projects, squads: [], selectedSquadId: null };
    const scope = resolveChatExecutionScope({
      ...options, scope: { project_ids: ["p", "q"], squads: [], requires_project: false },
    });
    expect(scope.availableProjects).toEqual(projects);
    expect(scope.defaultProjectId).toBeNull();
    expect(scope.workspaceScopeAllowed).toBe(true);
    const unknown = resolveChatExecutionScope({ ...options, scope: undefined });
    expect(unknown.availableProjects).toEqual([]);
    expect(unknown.workspaceScopeAllowed).toBe(false);
  });

  it("keeps a lead's projects in the intersection but does not infer one of several", () => {
    const projects = [project("p", agent.id), project("q"), project("other")];
    const scope = resolveChatExecutionScope({
      projects, squads: [squad("s")], selectedSquadId: "s",
      scope: { project_ids: ["p", "q"], requires_project: true, squads: [{ id: "s", project_ids: null }] },
    });
    expect(scope.availableProjects).toEqual(projects.slice(0, 2));
    expect(scope.defaultProjectId).toBeNull();
    expect(scope.needsProject).toBe(true);
  });

  it("does not treat a hidden squad restriction as a wildcard", () => {
    const scope = resolveChatExecutionScope({
      projects: [project("p")], squads: [squad("s")], selectedSquadId: "s",
      scope: { project_ids: ["p"], requires_project: false, squads: [{ id: "s", project_ids: [] }] },
    });
    expect(scope.availableProjects).toEqual([]);
    expect(scope.needsProject).toBe(true);
  });
});

it("does not rebind a direct session to a newly joined squad", () => {
  const scope = resolveChatExecutionScope({
    projects: [project("old"), project("new")], squads: [squad("s")], selectedSquadId: null, bound: true,
    scope: { requires_project: false, project_ids: ["old", "new"], squads: [{ id: "s", project_ids: ["new"] }] },
  });
  expect(scope.availableProjects.map((entry) => entry.id)).toEqual(["old", "new"]);
  expect(scope.defaultProjectId).toBeNull();
  expect(scope.defaultSquadId).toBeNull();
});
