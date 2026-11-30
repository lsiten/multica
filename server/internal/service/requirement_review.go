package service

import (
	"context"
	"errors"
	"fmt"
	"slices"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/issuestatus"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

const (
	RequirementConfirmKey      = "requirement-confirm"
	RequirementChangeReviewKey = "requirement-change-review"
	RequirementAcceptanceKey   = "requirement-acceptance"
	requirementSnapshotNote    = "Requirement review"
)

type RequirementReviewTarget struct {
	ID                  string `json:"id"`
	Number              int32  `json:"number"`
	Title               string `json:"title"`
	Status              string `json:"status"`
	RunID               string `json:"run_id,omitempty"`
	Attachments         int32  `json:"attachments,omitempty"`
	EvidenceFingerprint string `json:"evidence_fingerprint,omitempty"`
}

type RequirementReview struct {
	Revision            int64                     `json:"revision"`
	BaseRevision        int64                     `json:"base_revision,omitempty"`
	Targets             []RequirementReviewTarget `json:"targets,omitempty"`
	DeliveryFingerprint string                    `json:"delivery_fingerprint,omitempty"`
}

func isRequirementReview(key string) bool {
	return key == RequirementConfirmKey || key == RequirementChangeReviewKey || key == RequirementAcceptanceKey || key == RequirementBreakdownKey
}

// RequirementDocument reads the immutable checkpoint selected by a review.
func RequirementDocument(ctx context.Context, q *db.Queries, issue db.Issue, revision int64) (db.DocumentContentVersion, error) {
	return q.GetDocumentContentVersion(ctx, db.GetDocumentContentVersionParams{
		OwnerType: "issue", OwnerID: issue.ID, WorkspaceID: issue.WorkspaceID, Revision: revision,
	})
}

func prepareRequirementReview(ctx context.Context, q *db.Queries, source db.AgentTaskQueue, workspaceID pgtype.UUID, input *HumanRequestInput) error {
	// Only server-created review metadata is authoritative.
	input.RequirementReview = nil
	if input.Key != RequirementAcceptanceKey {
		input.AcceptanceChecks = nil
	}
	if input.Key != RequirementBreakdownKey {
		input.RequirementPlan = nil
	}
	if !isRequirementReview(input.Key) {
		return nil
	}
	issue, err := q.GetIssueInWorkspace(ctx, db.GetIssueInWorkspaceParams{ID: source.IssueID, WorkspaceID: workspaceID})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrHumanRequestInput
		}
		return err
	}
	if issue.Kind != "requirement" || input.ResponseMode == "chat_or_card" || input.Purpose != "" {
		return ErrHumanRequestInput
	}
	requirement, err := q.GetRequirementByIssue(ctx, db.GetRequirementByIssueParams{WorkspaceID: workspaceID, IssueID: issue.ID})
	if err != nil {
		return err
	}
	review := &RequirementReview{BaseRevision: requirement.ConfirmedRevision.Int64}
	input.RequirementReview = review

	switch input.Key {
	case RequirementConfirmKey:
		if input.Kind != "confirmation" || requirement.ConfirmedRevision.Valid {
			return ErrHumanRequestConflict
		}
	case RequirementChangeReviewKey:
		if !requirement.ConfirmedRevision.Valid {
			return ErrHumanRequestConflict
		}
		expectedKind := "choice"
		if input.AffectedScope == "none" {
			expectedKind = "confirmation"
		}
		if input.Kind != expectedKind {
			return ErrHumanRequestInput
		}
		baseline, err := RequirementDocument(ctx, q, issue, review.BaseRevision)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		if err == nil && baseline.Content.String == issue.Description.String {
			return ErrHumanRequestConflict
		}
		for _, choice := range input.Choices {
			switch choice.ID {
			case "keep", "redo", "cancel", "adjust":
			default:
				return ErrHumanRequestInput
			}
		}
		children, err := requirementTargets(ctx, q, issue, *input)
		if err != nil {
			return err
		}
		review.Targets = reviewTargets(children)
	case RequirementBreakdownKey:
		if !requirement.ConfirmedRevision.Valid {
			return ErrHumanRequestConflict
		}
		baseline, err := RequirementDocument(ctx, q, issue, review.BaseRevision)
		if err != nil {
			return err
		}
		if baseline.Content.String != issue.Description.String {
			return ErrHumanRequestConflict
		}
		review.Revision = review.BaseRevision
		return prepareRequirementPlan(ctx, q, issue, input)
	case RequirementAcceptanceKey:
		if input.Kind != "confirmation" || !requirement.ConfirmedRevision.Valid {
			return ErrHumanRequestConflict
		}
		baseline, err := RequirementDocument(ctx, q, issue, review.BaseRevision)
		if err != nil {
			return err
		}
		if baseline.Content.String != issue.Description.String {
			return ErrHumanRequestConflict
		}
		children, err := q.ListRequirementSubIssues(ctx, db.ListRequirementSubIssuesParams{WorkspaceID: workspaceID, RequirementIssueID: issue.ID})
		if err != nil {
			return err
		}
		if !requirementDeliveryReady(ctx, q, children) || !visibleRequirementTargets(issue, children) {
			return ErrHumanRequestConflict
		}
		review.Revision = review.BaseRevision
		review.Targets = reviewTargets(children)
		review.DeliveryFingerprint, err = q.RequirementDeliveryFingerprint(ctx, db.RequirementDeliveryFingerprintParams{WorkspaceID: workspaceID, IssueID: issue.ID})
		if err != nil {
			return err
		}
		return prepareRequirementAcceptanceChecks(ctx, q, issue, input)
	}

	latest, err := q.GetLatestDocumentContentVersion(ctx, db.GetLatestDocumentContentVersionParams{
		OwnerType: "issue", OwnerID: issue.ID, WorkspaceID: workspaceID,
	})
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	if latest.Note.String == requirementSnapshotNote && latest.Content.String == issue.Description.String {
		review.Revision = latest.Revision
		return nil
	}
	// The note prevents autosave merges. Merged checkpoints cannot be deleted
	// through document history, so an approved baseline stays readable.
	checkpoint, err := q.InsertDocumentContentVersion(ctx, db.InsertDocumentContentVersionParams{
		WorkspaceID: workspaceID, OwnerType: "issue", OwnerID: issue.ID, Revision: latest.Revision + 1,
		ContentType: "text/markdown", Content: pgtype.Text{String: issue.Description.String, Valid: true},
		SizeBytes: int64(len(issue.Description.String)), ActorType: "agent", ActorID: source.AgentID,
		Note: pgtype.Text{String: requirementSnapshotNote, Valid: true}, Merged: true,
	})
	if err != nil {
		return err
	}
	review.Revision = checkpoint.Revision
	return nil
}

func requirementTargets(ctx context.Context, q *db.Queries, issue db.Issue, input HumanRequestInput) ([]db.Issue, error) {
	switch input.AffectedScope {
	case "none":
		if len(input.AffectedIssueIDs) != 0 {
			return nil, ErrHumanRequestInput
		}
		return nil, nil
	case "all":
		if len(input.AffectedIssueIDs) != 0 {
			return nil, ErrHumanRequestInput
		}
	case "selected":
		if len(input.AffectedIssueIDs) == 0 {
			return nil, ErrHumanRequestInput
		}
	default:
		return nil, fmt.Errorf("%w: choose affected_scope none, selected, or all", ErrHumanRequestInput)
	}
	children, err := q.ListRequirementSubIssues(ctx, db.ListRequirementSubIssuesParams{WorkspaceID: issue.WorkspaceID, RequirementIssueID: issue.ID})
	if err != nil {
		return nil, err
	}
	if input.AffectedScope == "all" {
		if !visibleRequirementTargets(issue, children) {
			return nil, ErrHumanRequestForbidden
		}
		return children, nil
	}
	selected := make(map[string]bool, len(input.AffectedIssueIDs))
	for _, id := range input.AffectedIssueIDs {
		selected[id] = true
	}
	children = slices.DeleteFunc(children, func(child db.Issue) bool { return !selected[util.UUIDToString(child.ID)] })
	if len(children) != len(selected) {
		return nil, ErrHumanRequestConflict
	}
	if !visibleRequirementTargets(issue, children) {
		return nil, ErrHumanRequestForbidden
	}
	return children, nil
}

// The review card is visible to everyone who can see the root issue.
func visibleRequirementTargets(issue db.Issue, children []db.Issue) bool {
	for _, child := range children {
		if child.ProjectID != issue.ProjectID {
			return false
		}
	}
	return true
}

func reviewTargets(children []db.Issue) []RequirementReviewTarget {
	targets := make([]RequirementReviewTarget, 0, len(children))
	for _, child := range children {
		targets = append(targets, RequirementReviewTarget{ID: util.UUIDToString(child.ID), Number: child.Number, Title: child.Title, Status: child.Status})
	}
	slices.SortFunc(targets, func(a, b RequirementReviewTarget) int {
		if a.ID < b.ID {
			return -1
		}
		if a.ID > b.ID {
			return 1
		}
		return 0
	})
	return targets
}

func requirementDeliveryReady(ctx context.Context, q *db.Queries, children []db.Issue) bool {
	done := false
	for _, child := range children {
		switch issuestatus.Effective(ctx, q, child.WorkspaceID, child.Status) {
		case issuestatus.Done:
			done = true
		case issuestatus.Cancelled:
		default:
			return false
		}
	}
	return done
}
