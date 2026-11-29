package handler

import (
	"encoding/json"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/auth"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func (h *Handler) ListTaskE2EReports(w http.ResponseWriter, r *http.Request) {
	workspace, taskID, ok := h.requireTaskE2EReportAccess(w, r)
	if !ok {
		return
	}
	rows, err := h.Queries.ListWorkspaceE2ERunSummariesForTask(r.Context(), db.ListWorkspaceE2ERunSummariesForTaskParams{
		WorkspaceID: workspace, TaskID: taskID,
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load test reports")
		return
	}
	result := make([]e2eReportSummary, 0, len(rows))
	for _, row := range rows {
		result = append(result, e2eReportSummary{ID: row.ID, DeviceID: row.DeviceID, Status: row.Status, CreatedAt: row.CreatedAt.Time, Error: row.Error})
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, result)
}

func (h *Handler) GetTaskE2EReport(w http.ResponseWriter, r *http.Request) {
	workspace, taskID, ok := h.requireTaskE2EReportAccess(w, r)
	if !ok {
		return
	}
	reportID, ok := parseUUIDOrBadRequest(w, chi.URLParam(r, "reportId"), "report_id")
	if !ok {
		return
	}
	result, err := h.Queries.GetWorkspaceE2ERunForTask(r.Context(), db.GetWorkspaceE2ERunForTaskParams{
		WorkspaceID: workspace, TaskID: taskID, ID: reportID,
	})
	if err != nil || !json.Valid(result) {
		writeError(w, http.StatusNotFound, "test report not found")
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, json.RawMessage(result))
}

type e2eReportSummary struct {
	ID        pgtype.UUID `json:"id"`
	DeviceID  pgtype.UUID `json:"device_id"`
	Status    string      `json:"status"`
	CreatedAt time.Time   `json:"created_at"`
	Error     string      `json:"error,omitempty"`
}

func (h *Handler) requireTaskE2EReportAccess(w http.ResponseWriter, r *http.Request) (pgtype.UUID, pgtype.UUID, bool) {
	ctx := r.Context()
	workspace := ctxWorkspaceID(ctx)
	member, ok := h.requireWorkspaceMember(w, r, workspace, "workspace not found")
	if !ok {
		return pgtype.UUID{}, pgtype.UUID{}, false
	}
	taskID, ok := parseUUIDOrBadRequest(w, chi.URLParam(r, "taskId"), "task_id")
	if !ok {
		return pgtype.UUID{}, pgtype.UUID{}, false
	}
	if agent, isAgent := auth.TaskActorFromContext(ctx); isAgent && agent.TaskID != uuidToString(taskID) {
		writeError(w, http.StatusNotFound, "test reports not found")
		return pgtype.UUID{}, pgtype.UUID{}, false
	}
	task, err := h.Queries.GetAgentTask(ctx, taskID)
	if err != nil {
		writeError(w, http.StatusNotFound, "test reports not found")
		return pgtype.UUID{}, pgtype.UUID{}, false
	}
	scope, err := h.TaskService.ResolveTaskScopeChecked(ctx, task)
	if err != nil || scope.WorkspaceID != workspace || (scope.ChatSessionOwnerID != "" && scope.ChatSessionOwnerID != uuidToString(member.UserID)) {
		writeError(w, http.StatusNotFound, "test reports not found")
		return pgtype.UUID{}, pgtype.UUID{}, false
	}
	if !h.requireTaskVisible(w, r, workspace, task, http.StatusNotFound, "test reports not found") {
		return pgtype.UUID{}, pgtype.UUID{}, false
	}
	return parseUUID(workspace), taskID, true
}
