package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

var (
	ErrDeliveryInvalid   = errors.New("invalid project delivery request")
	ErrDeliveryConflict  = errors.New("delivery batch changed; refresh before saving")
	ErrDeliveryForbidden = errors.New("only project leads and workspace admins can change delivery batches")
)

type DeliveryItem struct {
	IssueID    string `json:"issue_id"`
	Required   bool   `json:"required"`
	Identifier string `json:"identifier,omitempty"`
}

type DeliveryRevision struct {
	ID         string         `json:"id"`
	Revision   int64          `json:"revision"`
	Title      string         `json:"title"`
	DueDate    string         `json:"due_date"`
	State      string         `json:"state"`
	Scope      []DeliveryItem `json:"scope"`
	Reason     string         `json:"reason"`
	ChangedBy  string         `json:"changed_by"`
	RecordedAt time.Time      `json:"recorded_at"`
}

type DeliveryRequirement struct {
	AcceptanceRequested bool   `json:"-"`
	AssigneeType        string `json:"assignee_type"`
	AssigneeID          string `json:"assignee_id,omitempty"`
	DueDate             string `json:"due_date,omitempty"`
	ChildCount          *int32 `json:"child_count,omitempty"`
	ID                  string `json:"id"`
	Identifier          string `json:"identifier"`
	Title               string `json:"title"`
	Phase               string `json:"phase"`
	HasDraft            bool   `json:"has_draft"`
	ReviewID            string `json:"review_id,omitempty"`
	ReviewerID          string `json:"reviewer_id,omitempty"`
}

type DeliveryRisk struct {
	Kind           string   `json:"kind"`
	IssueID        string   `json:"issue_id,omitempty"`
	Identifier     string   `json:"identifier,omitempty"`
	Title          string   `json:"title,omitempty"`
	RequirementIDs []string `json:"requirement_ids"`
	ReviewID       string   `json:"review_id,omitempty"`
	ReviewerID     string   `json:"reviewer_id,omitempty"`
}

type DeliveryBatch struct {
	Current  DeliveryRevision `json:"current"`
	Baseline DeliveryRevision `json:"baseline"`
	Risks    []DeliveryRisk   `json:"risks"`
}

type ProjectDeliveryView struct {
	WorkspaceID       string                 `json:"workspace_id"`
	ProjectID         string                 `json:"project_id"`
	Queue             []DeliveryQueueItem    `json:"queue"`
	AcceptanceWaiting int                    `json:"acceptance_waiting"`
	StartLimit        int                    `json:"start_limit"`
	Handoffs          []IssueWorkflowHandoff `json:"handoffs"`
	Batches           []DeliveryBatch        `json:"batches"`
	Requirements      []DeliveryRequirement  `json:"requirements"`
	CanManage         bool                   `json:"can_manage"`
}

type SaveProjectDelivery struct {
	ID               string         `json:"id,omitempty"`
	ExpectedRevision int64          `json:"expected_revision"`
	Title            string         `json:"title"`
	DueDate          string         `json:"due_date"`
	State            string         `json:"state"`
	Scope            []DeliveryItem `json:"scope"`
	Reason           string         `json:"reason"`
}

type MoveProjectDelivery struct {
	FromID       string `json:"from_id"`
	ToID         string `json:"to_id"`
	IssueID      string `json:"issue_id"`
	FromRevision int64  `json:"from_revision"`
	ToRevision   int64  `json:"to_revision"`
	Reason       string `json:"reason"`
}

type ProjectDeliveryService struct {
	Queries   *db.Queries
	TxStarter TxStarter
}

func CanManageProjectDelivery(project db.Project, member db.Member) bool {
	return !project.ArchivedAt.Valid && (member.Role == "owner" || member.Role == "admin" ||
		(member.Role == "member" && project.LeadType.String == "member" && project.LeadID == member.UserID))
}

func deliveryRevision(row db.ProjectDeliveryRevision) (DeliveryRevision, error) {
	scope := []DeliveryItem{}
	if err := json.Unmarshal(row.Scope, &scope); err != nil {
		return DeliveryRevision{}, err
	}
	return DeliveryRevision{
		ID: util.UUIDToString(row.BatchID), Revision: row.Revision, Title: row.Title,
		DueDate: row.DueDate.Time.Format(time.DateOnly), State: row.State, Scope: scope,
		Reason: row.Reason, ChangedBy: util.UUIDToString(row.ChangedBy), RecordedAt: row.RecordedAt.Time,
	}, nil
}

func (s ProjectDeliveryService) View(ctx context.Context, project db.Project, member db.Member) (ProjectDeliveryView, error) {
	view := ProjectDeliveryView{
		WorkspaceID: util.UUIDToString(project.WorkspaceID), ProjectID: util.UUIDToString(project.ID),
		Batches: []DeliveryBatch{}, Requirements: []DeliveryRequirement{}, CanManage: CanManageProjectDelivery(project, member),
	}
	tx, err := s.TxStarter.Begin(ctx)
	if err != nil {
		return view, err
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx, "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY"); err != nil {
		return view, err
	}
	q := s.Queries.WithTx(tx)
	rows, err := q.ListProjectDeliveryBatches(ctx, db.ListProjectDeliveryBatchesParams{WorkspaceID: project.WorkspaceID, ProjectID: project.ID})
	if err != nil {
		return view, err
	}
	baseRows, err := q.ListProjectDeliveryBaselines(ctx, db.ListProjectDeliveryBaselinesParams{WorkspaceID: project.WorkspaceID, ProjectID: project.ID})
	if err != nil {
		return view, err
	}
	requirements, err := deliveryRequirements(ctx, q, project)
	if err != nil {
		return view, err
	}
	view.Requirements = requirements
	view.Handoffs = []IssueWorkflowHandoff{}
	handoffs, err := q.ListProjectWorkflowHandoffs(ctx, db.ListProjectWorkflowHandoffsParams{WorkspaceID: project.WorkspaceID, ProjectID: project.ID})
	if err != nil {
		return view, err
	}
	ws, err := q.GetWorkspace(ctx, project.WorkspaceID)
	if err != nil {
		return view, err
	}
	for _, handoff := range handoffs {
		view.Handoffs = append(view.Handoffs, IssueWorkflowHandoffView(handoff, ws.IssuePrefix, member.UserID))
	}
	baselines := make(map[pgtype.UUID]db.ProjectDeliveryRevision, len(baseRows))
	for _, row := range baseRows {
		baselines[row.BatchID] = row
	}
	required := map[pgtype.UUID]bool{}
	for _, row := range rows {
		current, err := deliveryRevision(row)
		if err != nil {
			return view, err
		}
		base, err := deliveryRevision(baselines[row.BatchID])
		if err != nil {
			return view, err
		}
		view.Batches = append(view.Batches, DeliveryBatch{Current: current, Baseline: base, Risks: []DeliveryRisk{}})
		if current.State == "open" {
			for _, item := range current.Scope {
				if !item.Required {
					continue
				}
				id, err := util.ParseUUID(item.IssueID)
				if err != nil {
					return view, err
				}
				required[id] = true
			}
		}
	}
	ids := make([]pgtype.UUID, 0, len(required))
	for id := range required {
		ids = append(ids, id)
	}
	blockers, err := q.ListProjectDeliveryBlockers(ctx, db.ListProjectDeliveryBlockersParams{WorkspaceID: project.WorkspaceID, ProjectID: project.ID, RequirementIds: ids})
	if err != nil {
		return view, err
	}
	for i := range view.Batches {
		view.Batches[i].Risks = deliveryRisks(view.Batches[i].Current, requirements, blockers, ws.IssuePrefix)
	}
	view.Queue, view.AcceptanceWaiting, view.StartLimit, err = deliveryQueue(ctx, q, project, view.Batches, requirements, ws.IssuePrefix)
	if err != nil {
		return view, err
	}
	return view, tx.Commit(ctx)
}

func deliveryRequirements(ctx context.Context, q *db.Queries, project db.Project) ([]DeliveryRequirement, error) {
	ws, err := q.GetWorkspace(ctx, project.WorkspaceID)
	if err != nil {
		return nil, err
	}
	rows, err := q.ListProjectDeliveryRequirements(ctx, db.ListProjectDeliveryRequirementsParams{WorkspaceID: project.WorkspaceID, ProjectID: project.ID})
	if err != nil {
		return nil, err
	}
	out := make([]DeliveryRequirement, 0, len(rows))
	for _, row := range rows {
		phase := "delivery"
		switch {
		case row.Status == "cancelled" || row.StatusCategory == "closed":
			phase = "cancelled"
		case !row.SameProject:
			phase = "scope_moved"
		case row.Accepted && row.Unfinished == 0:
			phase = "accepted"
		case row.ConfirmedRevision == 0:
			phase = "review"
		case row.Children == 0:
			phase = "breakdown"
		case row.HasDraft && row.Unfinished == 0 && row.HasDelivery:
			phase = "change_review"
		case row.Unfinished == 0 && row.HasDelivery:
			phase = "acceptance"
		case row.Unfinished == 0:
			phase = "no_delivery"
		}
		item := DeliveryRequirement{
			AcceptanceRequested: row.AcceptanceRequested,
			ID:                  util.UUIDToString(row.ID), Identifier: ws.IssuePrefix + "-" + strconv.Itoa(int(row.Number)),
			Title: row.Title, Phase: phase, HasDraft: row.HasDraft, ReviewID: row.ReviewID, ReviewerID: row.ReviewerID,
		}
		if row.AssigneeID.Valid && row.AssigneeType.Valid {
			item.AssigneeType, item.AssigneeID = row.AssigneeType.String, util.UUIDToString(row.AssigneeID)
		}
		if row.DueDate.Valid {
			item.DueDate = row.DueDate.Time.Format(time.DateOnly)
		}
		if row.SameProject {
			item.ChildCount = &row.Children
		}
		out = append(out, item)
	}
	return out, nil
}

func deliveryRisks(batch DeliveryRevision, requirements []DeliveryRequirement, blockers []db.ListProjectDeliveryBlockersRow, prefix string) []DeliveryRisk {
	risks := []DeliveryRisk{}
	if batch.State != "open" {
		return risks
	}
	refs := map[string]DeliveryRequirement{}
	for _, req := range requirements {
		refs[req.ID] = req
	}
	required := map[string]bool{}
	for _, item := range batch.Scope {
		if !item.Required {
			continue
		}
		req, visible := refs[item.IssueID]
		if !visible {
			risks = append(risks, DeliveryRisk{Kind: "unavailable", RequirementIDs: []string{item.IssueID}})
			continue
		}
		if req.Phase == "accepted" {
			continue
		}
		if req.Phase != "cancelled" {
			required[item.IssueID] = true
		}
		switch req.Phase {
		case "review", "breakdown", "acceptance", "change_review", "cancelled", "no_delivery", "scope_moved":
			risks = append(risks, DeliveryRisk{Kind: req.Phase, IssueID: req.ID, Identifier: req.Identifier, Title: req.Title, RequirementIDs: []string{req.ID}, ReviewID: req.ReviewID, ReviewerID: req.ReviewerID})
		}
	}
	byBlocker := map[string]int{}
	for _, blocker := range blockers {
		req := util.UUIDToString(blocker.RequirementID)
		if !required[req] {
			continue
		}
		id := util.UUIDToString(blocker.BlockerID)
		index, exists := byBlocker[id]
		if !exists {
			kind := "dependency"
			if id == "" {
				kind = "external_dependency"
			}
			index = len(risks)
			byBlocker[id] = index
			identifier := ""
			if id != "" {
				identifier = IssueIdentifier(prefix, blocker.BlockerNumber)
			}
			risks = append(risks, DeliveryRisk{Kind: kind, IssueID: id, Identifier: identifier, Title: blocker.Title, RequirementIDs: []string{}})
		}
		if !slices.Contains(risks[index].RequirementIDs, req) {
			risks[index].RequirementIDs = append(risks[index].RequirementIDs, req)
		}
	}
	slices.SortStableFunc(risks, func(a, b DeliveryRisk) int { return len(b.RequirementIDs) - len(a.RequirementIDs) })
	return risks
}

func deliveryReason(raw string, required bool) (string, error) {
	reason := strings.TrimSpace(raw)
	if utf8.RuneCountInString(reason) > 500 || (required && reason == "") || strings.ContainsRune(reason, 0) {
		return "", fmt.Errorf("%w: provide a change reason of up to 500 characters", ErrDeliveryInvalid)
	}
	return reason, nil
}

func deliveryID(raw string) (pgtype.UUID, error) {
	id, err := util.ParseUUID(raw)
	if err != nil {
		return id, fmt.Errorf("%w: invalid identifier", ErrDeliveryInvalid)
	}
	return id, nil
}

func deliveryScope(scope []DeliveryItem) ([]DeliveryItem, []pgtype.UUID, error) {
	if len(scope) > 100 {
		return nil, nil, fmt.Errorf("%w: at most 100 requirements", ErrDeliveryInvalid)
	}
	ids := make([]pgtype.UUID, 0, len(scope))
	normalized := make([]DeliveryItem, 0, len(scope))
	seen := map[pgtype.UUID]bool{}
	for _, item := range scope {
		id, err := deliveryID(item.IssueID)
		if err != nil || seen[id] {
			return nil, nil, fmt.Errorf("%w: use unique requirement IDs", ErrDeliveryInvalid)
		}
		seen[id] = true
		ids = append(ids, id)
		normalized = append(normalized, DeliveryItem{IssueID: util.UUIDToString(id), Required: item.Required, Identifier: item.Identifier})
	}
	slices.SortFunc(normalized, func(a, b DeliveryItem) int { return strings.Compare(a.IssueID, b.IssueID) })
	return normalized, ids, nil
}

func (s ProjectDeliveryService) write(ctx context.Context, project db.Project, member db.Member, change func(*db.Queries, db.Project) error) error {
	tx, err := s.TxStarter.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	q := s.Queries.WithTx(tx)
	locked, err := q.TryProjectSupervisionLock(ctx, util.UUIDToString(project.ID))
	if err != nil {
		return err
	}
	if !locked {
		return ErrDeliveryConflict
	}
	if _, err := q.LockProjectForDelete(ctx, db.LockProjectForDeleteParams{ID: project.ID, WorkspaceID: project.WorkspaceID}); err != nil {
		return err
	}
	current, err := q.GetProjectInWorkspace(ctx, db.GetProjectInWorkspaceParams{ID: project.ID, WorkspaceID: project.WorkspaceID})
	if err != nil {
		return err
	}
	_, err = q.LockActiveMember(ctx, db.LockActiveMemberParams{UserID: member.UserID, WorkspaceID: project.WorkspaceID})
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrDeliveryForbidden
	}
	if err != nil {
		return err
	}
	active, err := q.GetMemberByUserAndWorkspace(ctx, db.GetMemberByUserAndWorkspaceParams{UserID: member.UserID, WorkspaceID: project.WorkspaceID})
	if err != nil {
		return err
	}
	if current.Visibility == "private" {
		users, err := q.ListProjectMemberUserIDs(ctx, db.ListProjectMemberUserIDsParams{WorkspaceID: project.WorkspaceID, ProjectID: project.ID})
		if err != nil {
			return err
		}
		if !slices.Contains(users, member.UserID) {
			return ErrDeliveryForbidden
		}
	}
	if !CanManageProjectDelivery(current, active) {
		return ErrDeliveryForbidden
	}
	if err := change(q, current); err != nil {
		return err
	}
	if err := q.MarkProjectSupervisionDirty(ctx, db.MarkProjectSupervisionDirtyParams{WorkspaceID: project.WorkspaceID, ProjectID: project.ID}); err != nil {
		return err
	}
	return tx.Commit(ctx)
}
