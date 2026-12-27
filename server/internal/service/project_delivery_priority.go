package service

import (
	"context"
	"errors"
	"math"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

type DeliveryQueueItem struct {
	ID                 string `json:"id"`
	Identifier         string `json:"identifier"`
	Title              string `json:"title"`
	RequiredDeliveries int    `json:"required_deliveries"`
	DueDate            string `json:"due_date,omitempty"`
}

type deliveryPriority struct {
	required int
	due      string
}

// One scope drives the workbench, automatic release, coordinator actions and
// claim checks. Its keys come from open required items, never optional scope.
type deliveryGoals struct {
	required  map[string]DeliveryRequirement
	deadlines map[string]string
	blockers  map[string]map[string]string
	parents   map[string]string
}

func newDeliveryGoals(batches []DeliveryBatch, requirements []DeliveryRequirement, rows []db.ListSupervisionIssuesRow) deliveryGoals {
	goals := deliveryGoals{
		required:  map[string]DeliveryRequirement{},
		deadlines: map[string]string{},
		blockers:  map[string]map[string]string{},
		parents:   map[string]string{},
	}
	refs := map[string]DeliveryRequirement{}
	for _, req := range requirements {
		refs[req.ID] = req
	}
	for _, batch := range batches {
		if batch.Current.State != "open" {
			continue
		}
		due := batch.Current.DueDate
		scoped := map[string]bool{}
		for _, item := range batch.Current.Scope {
			if !item.Required {
				continue
			}
			req := refs[item.IssueID]
			goals.required[item.IssueID] = req
			switch req.Phase {
			case "", "accepted", "cancelled", "scope_moved":
				continue
			}
			scoped[item.IssueID] = true
			if prior := goals.deadlines[item.IssueID]; prior == "" || due < prior {
				goals.deadlines[item.IssueID] = due
			}
		}
		for _, risk := range batch.Risks {
			if risk.Kind != "dependency" || risk.IssueID == "" {
				continue
			}
			for _, id := range risk.RequirementIDs {
				if !scoped[id] {
					continue
				}
				if goals.blockers[risk.IssueID] == nil {
					goals.blockers[risk.IssueID] = map[string]string{}
				}
				if prior := goals.blockers[risk.IssueID][id]; prior == "" || due < prior {
					goals.blockers[risk.IssueID][id] = due
				}
			}
		}
	}
	if len(goals.deadlines) > 0 {
		for _, row := range rows {
			if row.ParentIssueID.Valid {
				goals.parents[util.UUIDToString(row.ID)] = util.UUIDToString(row.ParentIssueID)
			}
		}
	}
	return goals
}

func (goals deliveryGoals) priority(id string) deliveryPriority {
	if len(goals.deadlines) == 0 {
		return deliveryPriority{}
	}
	linked := map[string]string{}
	for req, due := range goals.blockers[id] {
		linked[req] = due
	}
	seen := map[string]bool{}
	for current := id; current != "" && !seen[current]; current = goals.parents[current] {
		seen[current] = true
		if due, found := goals.deadlines[current]; found {
			linked[current] = due
		}
	}
	var due string
	for _, deadline := range linked {
		if due == "" || deadline < due {
			due = deadline
		}
	}
	return deliveryPriority{required: len(linked), due: due}
}

func (goals deliveryGoals) describe(snapshot *ProjectSupervisionSnapshot, mode string) {
	snapshot.RequiredTotal = len(goals.required)
	for id, req := range goals.required {
		if req.Phase != "accepted" {
			snapshot.RequiredRemaining++
		}
		if req.Phase == "acceptance" {
			snapshot.AcceptanceWaiting++
			if req.AcceptanceRequested {
				snapshot.AcceptanceRequested++
			} else {
				snapshot.AcceptanceIssueIDs = append(snapshot.AcceptanceIssueIDs, id)
			}
		}
	}
	slices.Sort(snapshot.AcceptanceIssueIDs)
	switch {
	case mode != SupervisionGoalDelivery:
		snapshot.GoalState = SupervisionGoalProject
	case snapshot.RequiredTotal == 0:
		snapshot.GoalState = "no_required_delivery"
	case snapshot.RequiredRemaining == 0:
		snapshot.GoalState = "delivery_complete"
	case len(goals.deadlines) == 0:
		snapshot.GoalState = "delivery_blocked"
	case snapshot.AcceptanceWaiting == len(goals.deadlines):
		snapshot.GoalState = "awaiting_acceptance"
	default:
		snapshot.GoalState = "delivery_active"
	}
}

func (goals deliveryGoals) allows(id string) bool {
	return goals.required[id].Phase != "acceptance" && goals.priority(id).required > 0
}

// Claims and coordinator actions check one issue at a time. Resolve only
// that issue's ancestry, without loading every project issue and its runs.
func (goals deliveryGoals) checkIssue(ctx context.Context, q *db.Queries, project db.Project, issue db.Issue) error {
	id := util.UUIDToString(issue.ID)
	if issue.ProjectID != project.ID || issue.WorkspaceID != project.WorkspaceID || len(goals.deadlines) == 0 || goals.required[id].Phase == "acceptance" {
		return ErrProjectSupervisionForbidden
	}
	if goals.allows(id) {
		return nil
	}
	if !issue.ParentIssueID.Valid {
		return ErrProjectSupervisionForbidden
	}
	if _, required := goals.deadlines[util.UUIDToString(issue.ParentIssueID)]; required {
		return nil
	}
	ancestors, err := q.ListIssueAncestors(ctx, db.ListIssueAncestorsParams{IssueID: issue.ParentIssueID, WorkspaceID: project.WorkspaceID, MaxDepth: math.MaxInt32})
	if err != nil {
		return err
	}
	// The query returns the most distant ancestor first. Stop at the first
	// project boundary, even if the chain later returns to this project.
	for i := len(ancestors) - 1; i >= 0; i-- {
		ancestor := ancestors[i]
		if ancestor.ProjectID != project.ID {
			break
		}
		if _, required := goals.deadlines[util.UUIDToString(ancestor.ID)]; required {
			return nil
		}
	}
	return ErrProjectSupervisionForbidden
}

func loadDeliveryGoals(ctx context.Context, q *db.Queries, project db.Project, rows []db.ListSupervisionIssuesRow) (deliveryGoals, error) {
	batches, requirements, err := supervisorDeliveryBatches(ctx, q, project)
	if err != nil {
		return deliveryGoals{}, err
	}
	return newDeliveryGoals(batches, requirements, rows), nil
}

func supervisorDeliveryBatches(ctx context.Context, q *db.Queries, project db.Project) ([]DeliveryBatch, []DeliveryRequirement, error) {
	rows, err := q.ListProjectDeliveryBatches(ctx, db.ListProjectDeliveryBatchesParams{WorkspaceID: project.WorkspaceID, ProjectID: project.ID})
	if err != nil {
		return nil, nil, err
	}
	batches := []DeliveryBatch{}
	required := map[pgtype.UUID]bool{}
	for _, row := range rows {
		if row.State != "open" {
			continue
		}
		batch, err := deliveryRevision(row)
		if err != nil {
			return nil, nil, err
		}
		batches = append(batches, DeliveryBatch{Current: batch})
		for _, item := range batch.Scope {
			if !item.Required {
				continue
			}
			id, err := util.ParseUUID(item.IssueID)
			if err != nil {
				return nil, nil, err
			}
			required[id] = true
		}
	}
	if len(required) == 0 {
		return batches, nil, nil
	}
	ids := make([]pgtype.UUID, 0, len(required))
	for id := range required {
		ids = append(ids, id)
	}
	requirements, err := deliveryRequirements(ctx, q, project)
	if err != nil {
		return nil, nil, err
	}
	blockers, err := q.ListProjectDeliveryBlockers(ctx, db.ListProjectDeliveryBlockersParams{WorkspaceID: project.WorkspaceID, ProjectID: project.ID, RequirementIds: ids})
	if err != nil {
		return nil, nil, err
	}
	for i := range batches {
		batches[i].Risks = deliveryRisks(batches[i].Current, requirements, blockers, "")
	}
	return batches, requirements, nil
}

func deliveryReleaseCapacity(config ProjectSupervisionConfig, reserved, awaitingAcceptance int) int {
	limit := config.BatchSize
	if awaitingAcceptance >= config.BatchSize {
		limit = max(1, limit/2)
	}
	return min(limit, max(0, config.MaxInFlight-reserved))
}

func deliveryQueue(ctx context.Context, q *db.Queries, project db.Project, batches []DeliveryBatch, requirements []DeliveryRequirement, prefix string) ([]DeliveryQueueItem, int, int, error) {
	queue := []DeliveryQueueItem{}
	if !slices.ContainsFunc(batches, func(b DeliveryBatch) bool { return b.Current.State == "open" && len(b.Current.Scope) > 0 }) {
		return queue, 0, 0, nil
	}
	config := DefaultProjectSupervisionConfig()
	var configuredBy pgtype.UUID
	policy, err := q.GetProjectSupervision(ctx, db.GetProjectSupervisionParams{WorkspaceID: project.WorkspaceID, ProjectID: project.ID})
	if err == nil {
		configuredBy = policy.ConfiguredBy
		config, err = supervisionConfig(policy.Config)
		if err != nil {
			return nil, 0, 0, err
		}
	} else if !errors.Is(err, pgx.ErrNoRows) {
		return nil, 0, 0, err
	}
	rows, err := q.ListSupervisionIssues(ctx, db.ListSupervisionIssuesParams{WorkspaceID: project.WorkspaceID, ProjectID: project.ID})
	if err != nil {
		return nil, 0, 0, err
	}
	goals := newDeliveryGoals(batches, requirements, rows)
	snapshot := buildSupervisionSnapshot(rows, config, prefix, time.Now().UTC(), goals)
	if err := (&ProjectSupervisionService{}).refineReadySnapshot(ctx, q, project, config, configuredBy, rows, &snapshot); err != nil {
		return nil, 0, 0, err
	}
	reserved, err := q.CountProjectExecutionRuns(ctx, db.CountProjectExecutionRunsParams{WorkspaceID: project.WorkspaceID, ProjectID: project.ID, Statuses: []string{"queued", "deferred", "dispatched", "running", "waiting_local_directory"}})
	if err != nil {
		return nil, 0, 0, err
	}
	available := deliveryReleaseCapacity(config, int(reserved), snapshot.AcceptanceWaiting)
	if snapshot.deliveryStopped() || snapshot.GoalState == "awaiting_acceptance" {
		available = 0
	}
	for _, item := range snapshot.Issues {
		if item.Category != "ready" || (item.AssigneeType != "agent" && item.AssigneeType != "squad") {
			continue
		}
		queue = append(queue, DeliveryQueueItem{ID: item.ID, Identifier: item.Identifier, Title: item.Title, RequiredDeliveries: item.RequiredDeliveries, DueDate: item.DeliveryDueDate})
		if len(queue) >= 20 {
			break
		}
	}
	return queue, snapshot.AcceptanceWaiting, available, nil
}
