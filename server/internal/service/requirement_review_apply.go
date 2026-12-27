package service

import (
	"context"
	"errors"
	"fmt"
	"slices"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/issuestatus"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

type requirementReviewEffects struct {
	updated   []requirementIssueUpdate
	cancelled []db.AgentTaskQueue
}

type requirementIssueUpdate struct {
	issue          db.Issue
	previousStatus string
}

// applyRequirementReview runs inside the request-response transaction, with the
// root issue already locked by lockHumanRequestScope.
func applyRequirementReview(ctx context.Context, q *db.Queries, row db.HumanRequest, input HumanRequestInput, answer HumanRequestAnswer) (requirementReviewEffects, error) {
	var effects requirementReviewEffects
	if !isRequirementReview(row.RequestKey) || answer.Decision == "reject" {
		return effects, nil
	}
	review := input.RequirementReview
	if review == nil || row.RequestKey != input.Key {
		return effects, ErrHumanRequestConflict
	}
	issue, err := q.GetIssueInWorkspace(ctx, db.GetIssueInWorkspaceParams{ID: row.IssueID, WorkspaceID: row.WorkspaceID})
	if err != nil {
		return effects, err
	}
	if issue.Kind != "requirement" {
		return effects, ErrHumanRequestConflict
	}
	requirement, err := q.GetRequirementByIssue(ctx, db.GetRequirementByIssueParams{WorkspaceID: issue.WorkspaceID, IssueID: issue.ID})
	if err != nil {
		return effects, err
	}
	// Multiple runs may have sent a review for the same draft. Only the
	// first successful decision advances the confirmed revision.
	if requirement.ConfirmedRevision.Int64 != review.BaseRevision {
		return effects, ErrHumanRequestConflict
	}
	version, err := RequirementDocument(ctx, q, issue, review.Revision)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return effects, ErrHumanRequestConflict
		}
		return effects, err
	}
	if version.Content.String != issue.Description.String {
		return effects, ErrHumanRequestConflict
	}

	switch row.RequestKey {
	case RequirementBreakdownKey:
		return effects, nil
	case RequirementChangeReviewKey:
		children, err := requirementTargets(ctx, q, issue, input)
		if err != nil {
			return effects, err
		}
		children, err = lockRequirementDelivery(ctx, q, issue, children)
		if err != nil {
			return effects, err
		}
		targets, err := changeReviewTargets(children)
		if err != nil {
			return effects, err
		}
		if !slices.Equal(review.Targets, targets) {
			return effects, ErrHumanRequestConflict
		}
		if input.AffectedScope != "none" {
			effects, err = applyRequirementImpact(ctx, q, children, answer.Answer)
			if err != nil {
				return effects, err
			}
		}
	case RequirementAcceptanceKey:
		if err := q.LockRequirementDeliveryTree(ctx, db.LockRequirementDeliveryTreeParams{
			WorkspaceID: issue.WorkspaceID, IssueID: issue.ID,
		}); err != nil {
			return effects, err
		}
		fingerprint, err := q.RequirementDeliveryFingerprint(ctx, db.RequirementDeliveryFingerprintParams{
			WorkspaceID: issue.WorkspaceID, IssueID: issue.ID,
		})
		if err != nil {
			return effects, err
		}
		if fingerprint == "" || fingerprint != review.DeliveryFingerprint {
			return effects, ErrHumanRequestConflict
		}
		// Separate runs can ask for the same receipt. An exact replay of
		// the original answer is handled before this transaction step.
		accepted, err := q.RequirementRevisionAccepted(ctx, db.RequirementRevisionAcceptedParams{
			WorkspaceID: issue.WorkspaceID, IssueID: issue.ID, Revision: review.Revision,
		})
		if err != nil {
			return effects, err
		}
		if accepted {
			return effects, ErrHumanRequestConflict
		}
		return effects, nil
	}

	_, err = q.ConfirmRequirement(ctx, db.ConfirmRequirementParams{
		WorkspaceID: issue.WorkspaceID, IssueID: issue.ID, ConfirmedBy: row.RecipientID,
		ConfirmedRevision: pgtype.Int8{Int64: review.Revision, Valid: true},
	})
	return effects, err
}

func lockRequirementDelivery(ctx context.Context, q *db.Queries, root db.Issue, children []db.Issue) ([]db.Issue, error) {
	for i := range children {
		child, err := q.LockIssueForDescriptionUpdate(ctx, db.LockIssueForDescriptionUpdateParams{
			WorkspaceID: root.WorkspaceID, ID: children[i].ID,
		})
		if err != nil {
			return nil, err
		}
		if child.ParentIssueID != root.ID || child.ProjectID != root.ProjectID {
			return nil, ErrHumanRequestConflict
		}
		children[i] = child
	}
	return children, nil
}

func applyRequirementImpact(ctx context.Context, q *db.Queries, children []db.Issue, impact string) (requirementReviewEffects, error) {
	var effects requirementReviewEffects
	status := ""
	switch impact {
	case "keep":
		return effects, nil
	case "redo":
		status = issuestatus.Todo
	case "cancel":
		status = issuestatus.Cancelled
	case "adjust":
	default:
		return effects, ErrHumanRequestInput
	}
	for _, child := range children {
		if status != "" {
			if _, err := q.UpdateIssueStatus(ctx, db.UpdateIssueStatusParams{ID: child.ID, WorkspaceID: child.WorkspaceID, Status: status}); err != nil {
				return effects, err
			}
			cancelled, err := q.CancelAgentTasksByIssue(ctx, child.ID)
			if err != nil {
				return effects, err
			}
			effects.cancelled = append(effects.cancelled, cancelled...)
		}
		_, err := q.SetIssueMetadataKey(ctx, db.SetIssueMetadataKeyParams{
			ID: child.ID, WorkspaceID: child.WorkspaceID, Key: "change_impact", Value: fmt.Appendf(nil, "%q", impact),
		})
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return effects, err
		}
		updated, err := q.GetIssueInWorkspace(ctx, db.GetIssueInWorkspaceParams{WorkspaceID: child.WorkspaceID, ID: child.ID})
		if err != nil {
			return effects, err
		}
		effects.updated = append(effects.updated, requirementIssueUpdate{issue: updated, previousStatus: child.Status})
	}
	return effects, SettleTerminalTaskState(ctx, q, effects.cancelled...)
}
