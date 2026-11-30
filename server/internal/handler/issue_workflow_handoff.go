package handler

import (
	"context"
	"encoding/json"
	"errors"
	"github.com/jackc/pgx/v5/pgtype"
	"log/slog"
	"net/http"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/multica-ai/multica/server/internal/service"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func (h *Handler) GetIssueWorkflowHandoff(w http.ResponseWriter, r *http.Request) {
	issue, ok := h.loadIssueForUser(w, r, chi.URLParam(r, "id"))
	if !ok {
		return
	}
	member, ok := h.workspaceMember(w, r, uuidToString(issue.WorkspaceID))
	if !ok {
		return
	}
	row, err := h.Queries.GetIssueWorkflowHandoff(r.Context(), db.GetIssueWorkflowHandoffParams{WorkspaceID: issue.WorkspaceID, IssueID: issue.ID})
	if errors.Is(err, pgx.ErrNoRows) {
		writeJSON(w, http.StatusOK, nil)
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not read issue handoff")
		return
	}
	writeJSON(w, http.StatusOK, service.IssueWorkflowHandoffView(row, h.getIssuePrefix(r.Context(), issue.WorkspaceID), member.UserID))
}

func (h *Handler) AcceptIssueWorkflowHandoff(w http.ResponseWriter, r *http.Request) {
	issue, ok := h.loadIssueForUser(w, r, chi.URLParam(r, "id"))
	if !ok {
		return
	}
	member, ok := h.workspaceMember(w, r, uuidToString(issue.WorkspaceID))
	if !ok {
		return
	}
	if member.Role == "guest" || r.Header.Get("X-Actor-Source") == "task_token" || issue.AssigneeType.String != "member" || issue.AssigneeID != member.UserID {
		writeError(w, http.StatusForbidden, "only the receiving member may accept the handoff")
		return
	}
	var input struct {
		ID string `json:"id"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&input); err != nil {
		writeError(w, http.StatusBadRequest, "invalid handoff response")
		return
	}
	id, ok := parseUUIDOrBadRequest(w, input.ID, "handoff id")
	if !ok {
		return
	}
	ctx := r.Context()
	tx, err := h.TxStarter.Begin(ctx)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not accept issue handoff")
		return
	}
	defer tx.Rollback(ctx)
	q := h.Queries.WithTx(tx)
	_, err = q.AcceptIssueWorkflowHandoff(r.Context(), db.AcceptIssueWorkflowHandoffParams{
		IssueID: issue.ID, WorkspaceID: issue.WorkspaceID, MemberID: member.UserID, HandoffID: id,
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not accept issue handoff")
		return
	}
	row, err := q.GetIssueWorkflowHandoff(r.Context(), db.GetIssueWorkflowHandoffParams{WorkspaceID: issue.WorkspaceID, IssueID: issue.ID})
	if errors.Is(err, pgx.ErrNoRows) || err == nil && (row.HandoffID != id || row.State != "accepted") {
		writeErrorCode(w, http.StatusConflict, "workflow_handoff_changed", "the handoff changed; refresh first")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not read issue handoff")
		return
	}
	if err := tx.Commit(ctx); err != nil {
		writeError(w, http.StatusInternalServerError, "could not accept issue handoff")
		return
	}
	writeJSON(w, http.StatusOK, service.IssueWorkflowHandoffView(row, h.getIssuePrefix(r.Context(), issue.WorkspaceID), member.UserID))
}

func recordWorkflowTransition(ctx context.Context, q *db.Queries, previous, issue db.Issue, handoff *workflowHandoff) (db.Issue, error) {
	if handoff == nil || (issue.Status == previous.Status && issue.AssigneeID == previous.AssigneeID &&
		issue.AssigneeType == previous.AssigneeType && issue.ProjectID == previous.ProjectID) {
		return issue, nil
	}
	return handoff.target.Record(ctx, q, issue)
}

func (h *Handler) linkCoalescedHandoffRun(ctx context.Context, issue db.Issue, runID pgtype.UUID) {
	var receipt struct {
		ID pgtype.UUID `json:"id"`
	}
	if json.Unmarshal(issue.WorkflowHandoff, &receipt) != nil || !receipt.ID.Valid {
		return
	}
	if err := h.Queries.LinkCoalescedWorkflowHandoffRun(ctx, db.LinkCoalescedWorkflowHandoffRunParams{
		WorkspaceID: issue.WorkspaceID, IssueID: issue.ID, HandoffID: receipt.ID, RunID: runID,
	}); err != nil {
		slog.Warn("link coalesced workflow handoff run", "issue_id", uuidToString(issue.ID), "error", err)
	}
}
