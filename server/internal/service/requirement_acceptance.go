package service

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/multica-ai/multica/server/internal/issuestatus"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

type RequirementAcceptanceCheck struct {
	Label        string   `json:"label"`
	Evidence     string   `json:"evidence"`
	IssueIDs     []string `json:"issue_ids"`
	NeedsRecheck bool     `json:"needs_recheck,omitempty"`
}

func prepareRequirementAcceptanceChecks(ctx context.Context, q *db.Queries, issue db.Issue, source db.AgentTaskQueue, input *HumanRequestInput) error {
	if len(input.AcceptanceChecks) == 0 || len(input.AcceptanceChecks) > 20 {
		return ErrHumanRequestInput
	}
	evidence, err := q.ListRequirementDeliveryEvidence(ctx, db.ListRequirementDeliveryEvidenceParams{
		WorkspaceID: issue.WorkspaceID, IssueID: issue.ID,
	})
	if err != nil {
		return err
	}
	// The readiness check, visible branch list and both fingerprints must
	// come from one database snapshot, including work nested below each branch.
	if len(evidence) == 0 {
		return ErrHumanRequestConflict
	}
	review := input.RequirementReview
	review.DeliveryFingerprint = evidence[0].DeliveryFingerprint
	review.Targets = make([]RequirementReviewTarget, 0, len(evidence))
	byID := make(map[string]db.ListRequirementDeliveryEvidenceRow, len(evidence))
	for _, row := range evidence {
		target := RequirementReviewTarget{
			ID: util.UUIDToString(row.IssueID), Number: row.Number, Title: row.Title, Status: row.IssueStatus,
			EvidenceFingerprint: row.Fingerprint, Attachments: row.Attachments,
		}
		if row.Status == "completed" {
			target.RunID = util.UUIDToString(row.RunID)
		}
		byID[target.ID] = row
		review.Targets = append(review.Targets, target)
	}

	previous, err := q.FindPreviousRequirementAcceptance(ctx, db.FindPreviousRequirementAcceptanceParams{
		WorkspaceID: issue.WorkspaceID, IssueID: issue.ID, Revision: review.Revision,
	})
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	old := map[string]string{}
	oldChecks := map[string]RequirementAcceptanceCheck{}
	if err == nil {
		var previousInput HumanRequestInput
		if json.Unmarshal(previous.Payload, &previousInput) == nil && previousInput.RequirementReview != nil {
			if previous.SourceTaskID != source.ID && previousInput.RequirementReview.DeliveryFingerprint == review.DeliveryFingerprint {
				return ErrHumanRequestConflict
			}
			for _, previousCheck := range previousInput.AcceptanceChecks {
				oldChecks[previousCheck.Label] = previousCheck
			}
			for _, target := range previousInput.RequirementReview.Targets {
				old[target.ID] = target.EvidenceFingerprint
			}
		}
	}
	hasPrevious := err == nil
	seen := map[string]bool{}
	covered := map[string]bool{}
	for i := range input.AcceptanceChecks {
		check := &input.AcceptanceChecks[i]
		check.Label = strings.TrimSpace(check.Label)
		if !shortText(check.Label, 180) || seen[check.Label] || !shortText(check.Evidence, 700) || len(check.IssueIDs) == 0 || len(check.IssueIDs) > 100 {
			return ErrHumanRequestInput
		}
		seen[check.Label] = true
		slices.Sort(check.IssueIDs)
		check.IssueIDs = slices.Compact(check.IssueIDs)
		previousCheck, exists := oldChecks[check.Label]
		check.NeedsRecheck = hasPrevious && (!exists || previousCheck.Evidence != check.Evidence || !slices.Equal(previousCheck.IssueIDs, check.IssueIDs))
		for _, id := range check.IssueIDs {
			now, found := byID[id]
			if !found {
				return ErrHumanRequestInput
			}
			covered[id] = true
			if hasPrevious && old[id] != now.Fingerprint {
				check.NeedsRecheck = true
			}
		}
	}
	for _, target := range review.Targets {
		if !covered[target.ID] && issuestatus.Effective(ctx, q, issue.WorkspaceID, target.Status) == issuestatus.Done {
			return ErrHumanRequestInput
		}
	}
	return nil
}
