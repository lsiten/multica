package handler

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"slices"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

type explicitProjectBindings struct {
	AgentIDs []string `json:"agent_ids"`
	SquadIDs []string `json:"squad_ids"`
}

func (expected *explicitProjectBindings) matches(row db.GetProjectScopeBindingsRow) bool {
	if expected == nil || expected.AgentIDs == nil || expected.SquadIDs == nil {
		return false
	}
	slices.Sort(expected.AgentIDs)
	slices.Sort(expected.SquadIDs)
	return slices.Equal(expected.AgentIDs, uuidsToStrings(row.AgentIds)) && slices.Equal(expected.SquadIDs, uuidsToStrings(row.SquadIds))
}

type executionScopeBindingsRequest struct {
	Expected *explicitProjectBindings `json:"expected"`
	AgentIDs []string                 `json:"agent_ids"`
	SquadIDs []string                 `json:"squad_ids"`
}

type executionScopeSource struct {
	AgentID string `json:"agent_id"`
	Source  string `json:"source"`
	SquadID string `json:"squad_id,omitempty"`
}
type executionScopeBindingsResponse struct {
	Sources           []executionScopeSource `json:"sources"`
	AgentIDs          []string               `json:"agent_ids"`
	SquadIDs          []string               `json:"squad_ids"`
	AutoAgentIDs      []string               `json:"auto_agent_ids"`
	InheritedAgentIDs []string               `json:"inherited_agent_ids"`
	EffectiveAgentIDs []string               `json:"effective_agent_ids"`
}

func projectExecutionScopeResponse(ctx context.Context, q *db.Queries, project db.Project, viewer db.Member, agentIDs, squadIDs []string) (executionScopeBindingsResponse, error) {
	response := executionScopeBindingsResponse{AgentIDs: append([]string{}, agentIDs...), SquadIDs: append([]string{}, squadIDs...), AutoAgentIDs: []string{}, InheritedAgentIDs: []string{}, EffectiveAgentIDs: []string{}, Sources: []executionScopeSource{}}
	sources := map[string][]executionScopeSource{}
	if project.LeadType.Valid && project.LeadType.String == "agent" && project.LeadID.Valid {
		id := uuidToString(project.LeadID)
		response.AutoAgentIDs = append(response.AutoAgentIDs, id)
		sources[id] = append(sources[id], executionScopeSource{AgentID: id, Source: "project_lead"})
	}
	for _, id := range agentIDs {
		sources[id] = append(sources[id], executionScopeSource{AgentID: id, Source: "explicit"})
	}
	inherited := map[string]bool{}
	for _, id := range squadIDs {
		members, err := q.ListSquadMembers(ctx, parseUUID(id))
		if err != nil {
			return response, err
		}
		for _, m := range members {
			if m.MemberType != "agent" {
				continue
			}
			agentID := uuidToString(m.MemberID)
			sources[agentID] = append(sources[agentID], executionScopeSource{AgentID: agentID, Source: "squad_binding", SquadID: id})
			if !inherited[agentID] {
				inherited[agentID] = true
				response.InheritedAgentIDs = append(response.InheritedAgentIDs, agentID)
			}
		}
	}
	agents, err := q.ListAgents(ctx, project.WorkspaceID)
	if err != nil {
		return response, err
	}
	for _, agent := range agents {
		if !isWorkspaceAdmin(viewer) && agent.OwnerID != viewer.UserID {
			if agent.PermissionMode != "public_to" {
				continue
			}
			targets, err := q.ListAgentInvocationTargets(ctx, agent.ID)
			if err != nil {
				return response, err
			}
			visible := false
			for _, target := range targets {
				if target.TargetType == "workspace" || (target.TargetType == "member" && target.TargetID == viewer.UserID) {
					visible = true
				}
			}
			if !visible {
				continue
			}
		}
		allowed, err := q.AgentMayUseProject(ctx, db.AgentMayUseProjectParams{LeadID: agent.ID, ID: project.ID})
		if err != nil {
			return response, err
		}
		if !allowed.Valid || !allowed.Bool {
			continue
		}
		id := uuidToString(agent.ID)
		response.EffectiveAgentIDs = append(response.EffectiveAgentIDs, id)
		if len(sources[id]) == 0 {
			sources[id] = []executionScopeSource{{AgentID: id, Source: "workspace_default"}}
		}
		response.Sources = append(response.Sources, sources[id]...)
	}
	return response, nil
}

func (h *Handler) GetProjectExecutionScopeBindings(w http.ResponseWriter, r *http.Request) {
	project, member, ok := h.loadProjectScopeBindingTarget(w, r)
	if !ok || member.Role == "" {
		return
	}
	row, err := h.Queries.GetProjectScopeBindings(r.Context(), project.ID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to list project bindings")
		return
	}
	resp, err := projectExecutionScopeResponse(r.Context(), h.Queries, project, member, uuidsToStrings(row.AgentIds), uuidsToStrings(row.SquadIds))
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to resolve project execution scope")
		return
	}
	writeJSON(w, http.StatusOK, resp)
}

func (h *Handler) UpdateProjectExecutionScopeBindings(w http.ResponseWriter, r *http.Request) {
	project, member, ok := h.loadProjectScopeBindingTarget(w, r)
	if !ok || !isWorkspaceAdmin(member) {
		if ok {
			writeError(w, http.StatusForbidden, "only workspace owners and admins may manage project bindings")
		}
		return
	}
	var req executionScopeBindingsRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	if req.AgentIDs == nil || req.SquadIDs == nil {
		writeError(w, http.StatusBadRequest, "incomplete project bindings")
		return
	}
	workspaceID := project.WorkspaceID
	agentIDs := make([]pgtype.UUID, 0, len(req.AgentIDs))
	for _, raw := range req.AgentIDs {
		id, valid := parseUUIDOrBadRequest(w, raw, "agent_id")
		if !valid {
			return
		}
		if _, err := h.Queries.GetAgentInWorkspace(r.Context(), db.GetAgentInWorkspaceParams{ID: id, WorkspaceID: workspaceID}); err != nil {
			writeError(w, http.StatusBadRequest, "agent is not in workspace")
			return
		}
		agentIDs = append(agentIDs, id)
	}
	squadIDs := make([]pgtype.UUID, 0, len(req.SquadIDs))
	for _, raw := range req.SquadIDs {
		id, valid := parseUUIDOrBadRequest(w, raw, "squad_id")
		if !valid {
			return
		}
		if _, err := h.Queries.GetSquadInWorkspace(r.Context(), db.GetSquadInWorkspaceParams{ID: id, WorkspaceID: workspaceID}); err != nil {
			writeError(w, http.StatusBadRequest, "squad is not in workspace")
			return
		}
		squadIDs = append(squadIDs, id)
	}
	tx, err := h.TxStarter.Begin(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to start binding transaction")
		return
	}
	defer tx.Rollback(r.Context())
	qtx := h.Queries.WithTx(tx)
	if _, err := qtx.LockProjectForDelete(r.Context(), db.LockProjectForDeleteParams{ID: project.ID, WorkspaceID: project.WorkspaceID}); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusNotFound, "project not found")
		} else {
			writeError(w, http.StatusInternalServerError, "failed to lock project bindings")
		}
		return
	}
	project, err = qtx.GetProjectInWorkspace(r.Context(), db.GetProjectInWorkspaceParams{ID: project.ID, WorkspaceID: project.WorkspaceID})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to reload project bindings")
		return
	}
	row, err := qtx.GetProjectScopeBindings(r.Context(), project.ID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to check project bindings")
		return
	}
	if !req.Expected.matches(row) {
		writeError(w, http.StatusConflict, "project bindings changed; reload before saving")
		return
	}
	if err := qtx.DeleteProjectAgentBindings(r.Context(), project.ID); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to replace agent bindings")
		return
	}
	if err := qtx.DeleteProjectSquadBindings(r.Context(), project.ID); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to replace squad bindings")
		return
	}
	creator := member.UserID
	for _, id := range agentIDs {
		if err := qtx.UpsertAgentProjectBinding(r.Context(), db.UpsertAgentProjectBindingParams{AgentID: id, ProjectID: project.ID, CreatedBy: creator}); err != nil {
			writeError(w, http.StatusInternalServerError, "failed to save agent binding")
			return
		}
	}
	for _, id := range squadIDs {
		if err := qtx.UpsertSquadProjectBinding(r.Context(), db.UpsertSquadProjectBindingParams{SquadID: id, ProjectID: project.ID, CreatedBy: creator}); err != nil {
			writeError(w, http.StatusInternalServerError, "failed to save squad binding")
			return
		}
	}
	saved, err := qtx.GetProjectScopeBindings(r.Context(), project.ID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to read saved project bindings")
		return
	}
	response, err := projectExecutionScopeResponse(r.Context(), qtx, project, member, uuidsToStrings(saved.AgentIds), uuidsToStrings(saved.SquadIds))
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to resolve project execution scope")
		return
	}
	if err := tx.Commit(r.Context()); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to commit project bindings")
		return
	}
	resp := projectToResponse(project)
	h.fillProjectIssueStats(r.Context(), &resp, project)
	resp.ResourceCount = h.loadProjectResourceCount(r.Context(), project.ID)
	h.publish(protocol.EventProjectUpdated, uuidToString(workspaceID), "member", uuidToString(member.UserID), map[string]any{"project": resp})
	writeJSON(w, http.StatusOK, response)
}

func (h *Handler) loadProjectScopeBindingTarget(w http.ResponseWriter, r *http.Request) (db.Project, db.Member, bool) {
	workspaceID := h.resolveWorkspaceID(r)
	wsUUID, ok := parseUUIDOrBadRequest(w, workspaceID, "workspace id")
	if !ok {
		return db.Project{}, db.Member{}, false
	}
	projectID, ok := parseUUIDOrBadRequest(w, chi.URLParam(r, "id"), "project id")
	if !ok {
		return db.Project{}, db.Member{}, false
	}
	project, err := h.Queries.GetProjectInWorkspace(r.Context(), db.GetProjectInWorkspaceParams{ID: projectID, WorkspaceID: wsUUID})
	if err != nil {
		if err == pgx.ErrNoRows {
			writeError(w, http.StatusNotFound, "project not found")
		} else {
			writeError(w, http.StatusInternalServerError, "failed to load project")
		}
		return db.Project{}, db.Member{}, false
	}
	if !h.requireProjectVisible(w, r, workspaceID, project.ID, http.StatusNotFound, "project not found") {
		return db.Project{}, db.Member{}, false
	}
	member, ok := h.workspaceMember(w, r, workspaceID)
	return project, member, ok
}
