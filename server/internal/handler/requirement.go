package handler

import (
	"encoding/json"
	"errors"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/multica-ai/multica/server/internal/service"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// RequirementResponse is the JSON for a requirement lifecycle (1:1 with a
// kind='requirement' issue). The requirement document is the backing issue's
// description; its revisions live in document_content_version.
type RequirementResponse struct {
	IssueID           string                    `json:"issue_id"`
	LifecycleStatus   string                    `json:"lifecycle_status"`
	ConfirmedRevision int64                     `json:"confirmed_revision,omitempty"`
	ConfirmedBy       *string                   `json:"confirmed_by,omitempty"`
	ConfirmedAt       *string                   `json:"confirmed_at,omitempty"`
	UnconfirmedChange bool                      `json:"unconfirmed_change"`
	DeliveryReady     bool                      `json:"delivery_ready"`
	ActiveReview      *requirementReviewSummary `json:"active_review,omitempty"`
	AcceptedRevision  int64                     `json:"accepted_revision,omitempty"`
}

type requirementReviewSummary struct {
	ID          string    `json:"id"`
	RecipientID string    `json:"recipient_id"`
	Key         string    `json:"key"`
	Revision    int64     `json:"revision"`
	ExpiresAt   time.Time `json:"expires_at"`
}

func requirementToResponse(r db.Requirement) RequirementResponse {
	resp := RequirementResponse{
		IssueID:           uuidToString(r.IssueID),
		LifecycleStatus:   r.LifecycleStatus,
		UnconfirmedChange: r.UnconfirmedChange,
	}
	if r.ConfirmedRevision.Valid {
		resp.ConfirmedRevision = r.ConfirmedRevision.Int64
	}
	if r.ConfirmedBy.Valid {
		s := uuidToString(r.ConfirmedBy)
		resp.ConfirmedBy = &s
	}
	if r.ConfirmedAt.Valid {
		t := r.ConfirmedAt.Time.Format("2006-01-02T15:04:05Z07:00")
		resp.ConfirmedAt = &t
	}
	return resp
}

// GetRequirement returns the lifecycle for a kind='requirement' issue, or 404
// when the issue is not a requirement.
func (h *Handler) GetRequirement(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")
	issue, ok := h.loadIssueForUser(w, r, id)
	if !ok {
		return
	}
	if issue.Kind != "requirement" {
		writeError(w, http.StatusNotFound, "not a requirement")
		return
	}
	req, err := h.Queries.GetRequirementByIssue(r.Context(), db.GetRequirementByIssueParams{
		IssueID:     issue.ID,
		WorkspaceID: issue.WorkspaceID,
	})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusNotFound, "requirement not found")
			return
		}
		writeError(w, http.StatusInternalServerError, "failed to load requirement")
		return
	}
	out := requirementToResponse(req)
	if req.ConfirmedRevision.Valid {
		// Legacy rows may have been reopened on edit. Their previously
		// confirmed checkpoint remains the delivery baseline.
		out.LifecycleStatus = "confirmed"
		version, err := service.RequirementDocument(r.Context(), h.Queries, issue, req.ConfirmedRevision.Int64)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusInternalServerError, "failed to load confirmed requirement document")
			return
		}
		out.UnconfirmedChange = errors.Is(err, pgx.ErrNoRows) || version.Content.String != issue.Description.String
		if !out.UnconfirmedChange {
			out.DeliveryReady, err = h.Queries.RequirementDeliveryReady(r.Context(), db.RequirementDeliveryReadyParams{
				WorkspaceID: issue.WorkspaceID, IssueID: issue.ID,
			})
			if err != nil {
				writeError(w, http.StatusInternalServerError, "failed to load delivery status")
				return
			}
		}
	}
	if out.ConfirmedRevision > 0 {
		accepted, err := h.Queries.RequirementRevisionAccepted(r.Context(), db.RequirementRevisionAcceptedParams{
			WorkspaceID: issue.WorkspaceID, IssueID: issue.ID, Revision: out.ConfirmedRevision,
		})
		if err != nil {
			writeError(w, http.StatusInternalServerError, "failed to load requirement acceptance")
			return
		}
		if accepted {
			out.AcceptedRevision = out.ConfirmedRevision
		}
	}
	reviews, err := h.Queries.ListPendingRequirementReviews(r.Context(), db.ListPendingRequirementReviewsParams{WorkspaceID: issue.WorkspaceID, IssueID: issue.ID})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load requirement reviews")
		return
	}
	for _, row := range reviews {
		var input service.HumanRequestInput
		if json.Unmarshal(row.Payload, &input) != nil || input.RequirementReview == nil || input.RequirementReview.BaseRevision != out.ConfirmedRevision {
			continue
		}
		version, err := service.RequirementDocument(r.Context(), h.Queries, issue, input.RequirementReview.Revision)
		if errors.Is(err, pgx.ErrNoRows) || (err == nil && version.Content.String != issue.Description.String) {
			continue
		}
		if err != nil {
			writeError(w, http.StatusInternalServerError, "failed to load review document")
			return
		}
		switch row.RequestKey {
		case service.RequirementChangeReviewKey:
			current, err := service.RequirementChangeCurrent(r.Context(), h.Queries, issue, input)
			if err != nil {
				writeError(w, http.StatusInternalServerError, "failed to load change review targets")
				return
			}
			if !current {
				continue
			}
		case service.RequirementAcceptanceKey:
			if !out.DeliveryReady || out.AcceptedRevision != 0 {
				continue
			}
			fingerprint, err := h.Queries.RequirementDeliveryFingerprint(r.Context(), db.RequirementDeliveryFingerprintParams{
				WorkspaceID: issue.WorkspaceID, IssueID: issue.ID,
			})
			if err != nil {
				writeError(w, http.StatusInternalServerError, "failed to load delivery evidence")
				return
			}
			if fingerprint == "" || fingerprint != input.RequirementReview.DeliveryFingerprint {
				continue
			}
		}
		out.ActiveReview = &requirementReviewSummary{
			ID: uuidToString(row.ID), RecipientID: uuidToString(row.RecipientID), Key: row.RequestKey,
			Revision: input.RequirementReview.Revision, ExpiresAt: row.ExpiresAt.Time,
		}
		break
	}
	writeJSON(w, http.StatusOK, out)
}
