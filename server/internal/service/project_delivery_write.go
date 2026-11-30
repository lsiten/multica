package service

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/dbid"
)

func (s ProjectDeliveryService) Save(ctx context.Context, project db.Project, member db.Member, input SaveProjectDelivery) (DeliveryRevision, error) {
	var out DeliveryRevision
	title := strings.TrimSpace(input.Title)
	if title == "" || utf8.RuneCountInString(title) > 100 || strings.ContainsRune(title, 0) || (input.State != "open" && input.State != "closed") {
		return out, ErrDeliveryInvalid
	}
	due, err := time.Parse(time.DateOnly, input.DueDate)
	if err != nil || due.Year() < 1 {
		return out, ErrDeliveryInvalid
	}
	creating := input.ID == ""
	if (creating && (input.ExpectedRevision != 0 || input.State != "open")) || (!creating && input.ExpectedRevision < 1) {
		return out, ErrDeliveryInvalid
	}
	reason, err := deliveryReason(input.Reason, !creating)
	if err != nil {
		return out, err
	}
	scope, ids, err := deliveryScope(input.Scope)
	if err != nil {
		return out, err
	}
	required := slices.ContainsFunc(scope, func(item DeliveryItem) bool { return item.Required })
	if creating && !required {
		return out, fmt.Errorf("%w: choose at least one required item", ErrDeliveryInvalid)
	}
	id := dbid.NewV7()
	if !creating {
		id, err = deliveryID(input.ID)
		if err != nil {
			return out, err
		}
	}
	err = s.write(ctx, project, member, func(q *db.Queries, current db.Project) error {
		if !creating {
			last, err := getDeliveryBatch(ctx, q, current, id)
			if err != nil {
				return err
			}
			if last.Revision != input.ExpectedRevision || last.State == "closed" {
				return ErrDeliveryConflict
			}
			if input.State == "closed" {
				prior, err := deliveryRevision(last)
				if err != nil {
					return err
				}
				sameScope := slices.EqualFunc(scope, prior.Scope, func(a, b DeliveryItem) bool {
					return a.IssueID == b.IssueID && a.Required == b.Required
				})
				if title != prior.Title || input.DueDate != prior.DueDate || !sameScope {
					return fmt.Errorf("%w: save scope changes before completing the batch", ErrDeliveryInvalid)
				}
				scope = prior.Scope
			}
		}
		if input.State == "open" {
			if err := captureDeliveryIdentifiers(ctx, q, current, scope, ids); err != nil {
				return err
			}
		}
		if input.State == "closed" {
			requiredIDs := make([]pgtype.UUID, 0, len(ids))
			for _, item := range scope {
				if item.Required {
					id, err := deliveryID(item.IssueID)
					if err != nil {
						return err
					}
					requiredIDs = append(requiredIDs, id)
				}
			}
			if err := captureDeliveryIdentifiers(ctx, q, current, nil, requiredIDs); err != nil {
				return err
			}
			requirements, err := deliveryRequirements(ctx, q, current)
			if err != nil {
				return err
			}
			ready := map[string]bool{}
			for _, req := range requirements {
				ready[req.ID] = req.Phase == "accepted"
			}
			for _, item := range scope {
				if item.Required && !ready[item.IssueID] {
					return fmt.Errorf("%w: accept each required item before completing the batch", ErrDeliveryConflict)
				}
			}
		}
		raw, err := json.Marshal(scope)
		if err != nil {
			return err
		}
		row, err := q.InsertProjectDeliveryRevision(ctx, db.InsertProjectDeliveryRevisionParams{
			WorkspaceID: current.WorkspaceID, ProjectID: current.ID, BatchID: id, Revision: input.ExpectedRevision + 1,
			Title: title, DueDate: pgtype.Date{Time: due, Valid: true}, State: input.State, Scope: raw, Reason: reason, ChangedBy: member.UserID,
		})
		if err != nil {
			return err
		}
		out, err = deliveryRevision(row)
		return err
	})
	return out, err
}

func (s ProjectDeliveryService) Move(ctx context.Context, project db.Project, member db.Member, input MoveProjectDelivery) ([]DeliveryRevision, error) {
	fromID, err := deliveryID(input.FromID)
	if err != nil {
		return nil, err
	}
	toID, err := deliveryID(input.ToID)
	if err != nil {
		return nil, err
	}
	issueID, err := deliveryID(input.IssueID)
	if err != nil {
		return nil, err
	}
	if fromID == toID || input.FromRevision < 1 || input.ToRevision < 1 {
		return nil, ErrDeliveryInvalid
	}
	reason, err := deliveryReason(input.Reason, true)
	if err != nil {
		return nil, err
	}
	out := []DeliveryRevision{}
	err = s.write(ctx, project, member, func(q *db.Queries, current db.Project) error {
		from, err := getDeliveryBatch(ctx, q, current, fromID)
		if err != nil {
			return err
		}
		to, err := getDeliveryBatch(ctx, q, current, toID)
		if err != nil {
			return err
		}
		if from.Revision != input.FromRevision || to.Revision != input.ToRevision || from.State != "open" || to.State != "open" {
			return ErrDeliveryConflict
		}
		a, err := deliveryRevision(from)
		if err != nil {
			return err
		}
		b, err := deliveryRevision(to)
		if err != nil {
			return err
		}
		id := util.UUIDToString(issueID)
		index := slices.IndexFunc(a.Scope, func(item DeliveryItem) bool { return item.IssueID == id })
		if index < 0 || len(b.Scope) >= 100 || slices.ContainsFunc(b.Scope, func(item DeliveryItem) bool { return item.IssueID == id }) {
			return ErrDeliveryConflict
		}
		if err := captureDeliveryIdentifiers(ctx, q, current, a.Scope[index:index+1], []pgtype.UUID{issueID}); err != nil {
			return err
		}
		b.Scope = append(b.Scope, a.Scope[index])
		a.Scope = slices.Delete(a.Scope, index, index+1)
		for i, row := range []db.ProjectDeliveryRevision{from, to} {
			scope := [][]DeliveryItem{a.Scope, b.Scope}[i]
			normalized, _, err := deliveryScope(scope)
			if err != nil {
				return err
			}
			raw, err := json.Marshal(normalized)
			if err != nil {
				return err
			}
			stored, err := q.InsertProjectDeliveryRevision(ctx, db.InsertProjectDeliveryRevisionParams{
				WorkspaceID: row.WorkspaceID, ProjectID: row.ProjectID, BatchID: row.BatchID, Revision: row.Revision + 1,
				Title: row.Title, DueDate: row.DueDate, State: row.State, Scope: raw, Reason: reason, ChangedBy: member.UserID,
			})
			if err != nil {
				return err
			}
			revision, err := deliveryRevision(stored)
			if err != nil {
				return err
			}
			out = append(out, revision)
		}
		return nil
	})
	return out, err
}

func getDeliveryBatch(ctx context.Context, q *db.Queries, project db.Project, id pgtype.UUID) (db.ProjectDeliveryRevision, error) {
	return q.GetProjectDeliveryBatch(ctx, db.GetProjectDeliveryBatchParams{WorkspaceID: project.WorkspaceID, ProjectID: project.ID, BatchID: id})
}

func captureDeliveryIdentifiers(ctx context.Context, q *db.Queries, project db.Project, scope []DeliveryItem, ids []pgtype.UUID) error {
	if len(ids) == 0 {
		return nil
	}
	valid, err := q.ListProjectDeliveryRequirementsForUpdate(ctx, db.ListProjectDeliveryRequirementsForUpdateParams{
		WorkspaceID: project.WorkspaceID, ProjectID: project.ID, IssueIds: ids,
	})
	if err != nil {
		return err
	}
	if len(valid) != len(ids) {
		return fmt.Errorf("%w: choose requirements in this project", ErrDeliveryInvalid)
	}
	if len(scope) != 0 {
		workspace, err := q.GetWorkspace(ctx, project.WorkspaceID)
		if err != nil {
			return err
		}
		identifiers := make(map[string]string, len(valid))
		for _, row := range valid {
			identifiers[util.UUIDToString(row.ID)] = IssueIdentifier(workspace.IssuePrefix, row.Number)
		}
		for index := range scope {
			scope[index].Identifier = identifiers[scope[index].IssueID]
		}
	}
	return nil
}

type DeliveryHistory struct {
	Revisions []DeliveryRevision `json:"revisions"`
	HasMore   bool               `json:"has_more"`
}

func (s ProjectDeliveryService) History(ctx context.Context, project db.Project, batchID pgtype.UUID, before int64) (DeliveryHistory, error) {
	out := DeliveryHistory{Revisions: []DeliveryRevision{}}
	rows, err := s.Queries.ListProjectDeliveryHistory(ctx, db.ListProjectDeliveryHistoryParams{WorkspaceID: project.WorkspaceID, ProjectID: project.ID, BatchID: batchID, BeforeRevision: before})
	if err != nil {
		return out, err
	}
	out.HasMore = len(rows) > 20
	if out.HasMore {
		rows = rows[:20]
	}
	for _, row := range rows {
		revision, err := deliveryRevision(row)
		if err != nil {
			return out, err
		}
		out.Revisions = append(out.Revisions, revision)
	}
	return out, nil
}
