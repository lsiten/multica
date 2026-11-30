package service

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/dbid"
)

type IssueWorkflowHandoff struct {
	ID              string    `json:"id"`
	IssueID         string    `json:"issue_id"`
	Identifier      string    `json:"identifier"`
	Title           string    `json:"title"`
	AssigneeType    string    `json:"assignee_type"`
	AssigneeID      string    `json:"assignee_id,omitempty"`
	State           string    `json:"state"`
	SentAt          time.Time `json:"sent_at"`
	CurrentRunID    string    `json:"current_run_id,omitempty"`
	PreviousRunID   string    `json:"previous_run_id,omitempty"`
	AttachmentCount int32     `json:"attachment_count"`
	CanAccept       bool      `json:"can_accept"`
}

func IssueWorkflowHandoffView(row db.CurrentIssueWorkflowHandoff, prefix string, viewer pgtype.UUID) IssueWorkflowHandoff {
	return IssueWorkflowHandoff{
		ID: util.UUIDToString(row.HandoffID), IssueID: util.UUIDToString(row.IssueID), Identifier: IssueIdentifier(prefix, row.Number),
		Title: row.Title, AssigneeType: row.AssigneeType.String, AssigneeID: util.UUIDToString(row.AssigneeID),
		State: row.State, SentAt: row.SentAt.Time, CurrentRunID: util.UUIDToString(row.CurrentRunID),
		PreviousRunID: util.UUIDToString(row.PreviousRunID), AttachmentCount: row.AttachmentCount,
		CanAccept: viewer.Valid && viewer == row.AssigneeID && row.AssigneeType.String == "member" && row.State == "sent",
	}
}

type WorkflowHandoffTarget struct {
	Type        string
	ID          pgtype.UUID
	Unavailable bool
}

func (target WorkflowHandoffTarget) Record(ctx context.Context, q *db.Queries, issue db.Issue) (db.Issue, error) {
	return q.RecordIssueWorkflowHandoff(ctx, db.RecordIssueWorkflowHandoffParams{
		WorkspaceID: issue.WorkspaceID, IssueID: issue.ID, HandoffID: dbid.NewV7(),
		TargetType: pgtype.Text{String: target.Type, Valid: target.Type != ""}, TargetID: target.ID, Unavailable: target.Unavailable,
	})
}
