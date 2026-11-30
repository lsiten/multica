package service

import (
	"context"
	"errors"
	"slices"
	"strings"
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

func rankDeliveryWork(batches []DeliveryBatch, requirements []DeliveryRequirement, rows []db.ListSupervisionIssuesRow, snapshot *ProjectSupervisionSnapshot) {
	phases := map[string]string{}
	for _, req := range requirements {
		phases[req.ID] = req.Phase
	}
	deadlines := map[string]string{}
	blockers := map[string]map[string]string{}
	for _, batch := range batches {
		if batch.Current.State != "open" {
			continue
		}
		due := batch.Current.DueDate
		for _, item := range batch.Current.Scope {
			phase := phases[item.IssueID]
			if item.Required && phase != "" && phase != "accepted" && phase != "cancelled" {
				if prior := deadlines[item.IssueID]; prior == "" || due < prior {
					deadlines[item.IssueID] = due
				}
			}
		}
		for _, risk := range batch.Risks {
			if risk.Kind != "dependency" || risk.IssueID == "" {
				continue
			}
			if blockers[risk.IssueID] == nil {
				blockers[risk.IssueID] = map[string]string{}
			}
			for _, id := range risk.RequirementIDs {
				if phase := phases[id]; phase == "" || phase == "accepted" || phase == "cancelled" {
					continue
				}
				if prior := blockers[risk.IssueID][id]; prior == "" || due < prior {
					blockers[risk.IssueID][id] = due
				}
			}
		}
	}
	if len(deadlines) == 0 {
		return
	}
	byID := map[string]db.ListSupervisionIssuesRow{}
	for _, row := range rows {
		byID[util.UUIDToString(row.ID)] = row
	}
	priorities := map[string]deliveryPriority{}
	for index := range snapshot.Issues {
		item := &snapshot.Issues[index]
		linked := map[string]string{}
		for id, due := range blockers[item.ID] {
			linked[id] = due
		}
		seen := map[string]bool{}
		for current := item.ID; current != "" && !seen[current]; current = util.UUIDToString(byID[current].ParentIssueID) {
			seen[current] = true
			if due := deadlines[current]; due != "" {
				linked[current] = due
			}
		}
		var due string
		for _, deadline := range linked {
			if due == "" || deadline < due {
				due = deadline
			}
		}
		priorities[item.ID] = deliveryPriority{required: len(linked), due: due}
		item.RequiredDeliveries, item.DeliveryDueDate = len(linked), due
	}
	for id := range deadlines {
		if phases[id] == "acceptance" {
			snapshot.AcceptanceWaiting++
		}
	}
	slices.SortStableFunc(snapshot.Issues, func(a, b SupervisionIssue) int {
		left, right := priorities[a.ID], priorities[b.ID]
		if left.required != right.required {
			return right.required - left.required
		}
		return strings.Compare(left.due, right.due)
	})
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
	snapshot := buildSupervisionSnapshot(rows, config, prefix, time.Now().UTC())
	if err := (&ProjectSupervisionService{}).refineReadySnapshot(ctx, q, project, config, configuredBy, rows, &snapshot); err != nil {
		return nil, 0, 0, err
	}
	rankDeliveryWork(batches, requirements, rows, &snapshot)
	reserved, err := q.CountProjectExecutionRuns(ctx, db.CountProjectExecutionRunsParams{WorkspaceID: project.WorkspaceID, ProjectID: project.ID, Statuses: []string{"queued", "deferred", "dispatched", "running", "waiting_local_directory"}})
	if err != nil {
		return nil, 0, 0, err
	}
	available := deliveryReleaseCapacity(config, int(reserved), snapshot.AcceptanceWaiting)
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
