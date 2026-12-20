package handler

import (
	"net/http"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/projectaccess"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

type chatSquadScope struct {
	ID string `json:"id"`
	// Null inherits the agent's projects. An empty list has no visible matches.
	ProjectIDs []string `json:"project_ids"`
}

type chatExecutionScope struct {
	ProjectIDs      []string         `json:"project_ids"`
	Squads          []chatSquadScope `json:"squads"`
	RequiresProject bool             `json:"requires_project"`
}

// GetChatExecutionScope returns the caller's choices, not the workspace's
// roster or project administration records. The send transaction rechecks them.
func (h *Handler) GetChatExecutionScope(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	agent, ok := h.loadAgentForUser(w, r, chi.URLParam(r, "id"))
	if !ok {
		return
	}
	ws := uuidToString(agent.WorkspaceID)
	kind, id := h.resolveActor(r, requestUserID(r), ws)
	if agent.ArchivedAt.Valid || !h.canInvokeAgent(r.Context(), agent, kind, id, h.invokeOriginatorFromRequest(r, kind, id), ws) {
		writeError(w, http.StatusForbidden, "agent_unavailable")
		return
	}
	hidden, ok := h.requestHiddenProjects(w, r, ws)
	if !ok {
		return
	}
	var ownerHidden projectaccess.Hidden
	if agent.OwnerID.Valid {
		var err error
		ownerHidden, err = projectaccess.ForPrincipals(r.Context(), h.Queries, agent.WorkspaceID, agent.OwnerID)
		if err != nil {
			writeProjectAccessError(w, r, ws, err)
			return
		}
	}
	rows, err := h.Queries.ListAgentChatScope(r.Context(), db.ListAgentChatScopeParams{
		WorkspaceID: agent.WorkspaceID, AgentID: agent.ID,
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to list chat execution scope")
		return
	}
	out := chatExecutionScope{ProjectIDs: []string{}, Squads: []chatSquadScope{}}
	visible := make(map[pgtype.UUID]bool)
	for _, row := range rows {
		switch row.Kind {
		case "restricted":
			out.RequiresProject = true
		case "project":
			if hidden.CanSeeProject(row.ProjectID) && ownerHidden.CanSeeProject(row.ProjectID) {
				visible[row.ProjectID] = true
				out.ProjectIDs = append(out.ProjectIDs, uuidToString(row.ProjectID))
			}
		}
	}
	indices := make(map[pgtype.UUID]int)
	for _, row := range rows {
		if row.Kind != "squad" {
			continue
		}
		index, found := indices[row.SquadID]
		if !found {
			index = len(out.Squads)
			indices[row.SquadID] = index
			out.Squads = append(out.Squads, chatSquadScope{ID: uuidToString(row.SquadID)})
		}
		squad := &out.Squads[index]
		if row.ProjectID.Valid {
			if squad.ProjectIDs == nil {
				squad.ProjectIDs = []string{}
			}
			if visible[row.ProjectID] {
				squad.ProjectIDs = append(squad.ProjectIDs, uuidToString(row.ProjectID))
			}
		}
	}
	writeJSON(w, http.StatusOK, out)
}
