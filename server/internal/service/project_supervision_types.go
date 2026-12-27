package service

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"sort"
	"strconv"
	"time"

	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

const (
	ProjectSupervisionContextType = "project_supervision"
	SupervisionGoalProject        = "project"
	SupervisionGoalDelivery       = "delivery"
)

var ErrProjectSupervisionConflict = errors.New("project supervision changed; reload and retry")
var ErrProjectSupervisionForbidden = errors.New("project supervision authority is unavailable")
var ErrProjectExecutionCapacity = errors.New("project execution capacity is full")

type ProjectSupervisionConfig struct {
	GoalMode            string   `json:"goal_mode"`
	AutoAdvance         bool     `json:"auto_advance"`
	MaxInFlight         int      `json:"max_in_flight"`
	BatchSize           int      `json:"batch_size"`
	ScanIntervalSeconds int      `json:"scan_interval_seconds"`
	StaleAfterSeconds   int      `json:"stale_after_seconds"`
	NoProgressLimit     int      `json:"no_progress_limit"`
	ReadyStatuses       []string `json:"ready_statuses"`
}

func DefaultProjectSupervisionConfig() ProjectSupervisionConfig {
	return ProjectSupervisionConfig{GoalMode: SupervisionGoalProject, MaxInFlight: 3, BatchSize: 3, ScanIntervalSeconds: 300, StaleAfterSeconds: 900, NoProgressLimit: 3, ReadyStatuses: []string{"todo"}}
}
func (c ProjectSupervisionConfig) Validate() error {
	if c.GoalMode != "" && c.GoalMode != SupervisionGoalProject && c.GoalMode != SupervisionGoalDelivery {
		return errors.New("goal_mode must be project or delivery")
	}
	if c.MaxInFlight < 1 || c.MaxInFlight > 100 || c.BatchSize < 1 || c.BatchSize > c.MaxInFlight || c.ScanIntervalSeconds < 60 || c.ScanIntervalSeconds > 3600 || c.StaleAfterSeconds < 60 || c.StaleAfterSeconds > 86400 || c.NoProgressLimit < 1 || c.NoProgressLimit > 10 || len(c.ReadyStatuses) == 0 || len(c.ReadyStatuses) > 20 {
		return errors.New("invalid project supervision policy")
	}
	seen := map[string]bool{}
	for _, key := range c.ReadyStatuses {
		if seen[key] {
			return errors.New("duplicate ready status")
		}
		seen[key] = true
		if key == "" || key == "backlog" || key == "triage" || key == "done" || key == "cancelled" {
			return errors.New("paused and terminal statuses cannot be automatic ready statuses")
		}
	}
	return nil
}
func supervisionConfig(raw []byte) (ProjectSupervisionConfig, error) {
	c := DefaultProjectSupervisionConfig()
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &c); err != nil {
			return c, err
		}
	}
	if c.GoalMode == "" {
		c.GoalMode = SupervisionGoalProject
	}
	return c, c.Validate()
}

type ProjectCoordinationContext struct {
	Type           string `json:"type"`
	WorkspaceID    string `json:"workspace_id"`
	ProjectID      string `json:"project_id"`
	RequesterID    string `json:"requester_id"`
	PolicyRevision int64  `json:"policy_revision"`
	CheckedVersion int64  `json:"checked_version"`
	Fingerprint    string `json:"fingerprint"`
	Prompt         string `json:"prompt"`
}

func ProjectCoordination(task db.AgentTaskQueue) (ProjectCoordinationContext, bool) {
	var c ProjectCoordinationContext
	err := json.Unmarshal(task.Context, &c)
	return c, err == nil && c.Type == ProjectSupervisionContextType
}

type SupervisionIssue struct {
	RequiredDeliveries  int     `json:"required_deliveries,omitempty"`
	DeliveryDueDate     string  `json:"delivery_due_date,omitempty"`
	ID                  string  `json:"id"`
	Identifier          string  `json:"identifier"`
	Title               string  `json:"title"`
	Status              string  `json:"status"`
	Revision            int64   `json:"revision"`
	AssigneeType        string  `json:"assignee_type"`
	AssigneeID          *string `json:"assignee_id"`
	Category            string  `json:"category"`
	Reason              string  `json:"reason"`
	ActiveRuns          int32   `json:"active_runs"`
	DownstreamCount     int32   `json:"downstream_count,omitempty"`
	ConsecutiveFailures int32   `json:"consecutive_failures,omitempty"`
	AgeSeconds          int64   `json:"age_seconds"`
}
type SupervisionCounts struct {
	Ready      int `json:"ready"`
	Unassigned int `json:"unassigned"`
	Executing  int `json:"executing"`
	Review     int `json:"review"`
	Blocked    int `json:"blocked"`
	Paused     int `json:"paused"`
	Stalled    int `json:"stalled"`
}
type ProjectSupervisionSnapshot struct {
	GoalState           string `json:"goal_state"`
	RequiredTotal       int    `json:"required_total"`
	RequiredRemaining   int    `json:"required_remaining"`
	ExcludedIssues      int    `json:"excluded_issues"`
	AcceptanceRequested int    `json:"acceptance_requested"`
	AcceptanceWaiting   int    `json:"acceptance_waiting"`
	// Only these requirements need a new acceptance request. Existing live
	// requests already identify their reviewer and must not be duplicated.
	AcceptanceIssueIDs []string           `json:"acceptance_issue_ids,omitempty"`
	Counts             SupervisionCounts  `json:"counts"`
	Issues             []SupervisionIssue `json:"issues"`
	Fingerprint        string             `json:"fingerprint"`
	OldestReadySeconds int64              `json:"oldest_ready_seconds"`
	Actionable         int                `json:"actionable"`
}

func (snapshot ProjectSupervisionSnapshot) deliveryStopped() bool {
	switch snapshot.GoalState {
	case "no_required_delivery", "delivery_complete", "delivery_blocked":
		return true
	case "awaiting_acceptance":
		return snapshot.Actionable == 0 && len(snapshot.AcceptanceIssueIDs) == 0
	default:
		return false
	}
}

func buildSupervisionSnapshot(rows []db.ListSupervisionIssuesRow, c ProjectSupervisionConfig, prefix string, now time.Time, goals deliveryGoals) ProjectSupervisionSnapshot {
	result := ProjectSupervisionSnapshot{GoalState: SupervisionGoalProject, Issues: []SupervisionIssue{}}
	goals.describe(&result, c.GoalMode)
	ready := map[string]bool{}
	for _, status := range c.ReadyStatuses {
		ready[status] = true
	}
	fingerprints := []string{}
	for _, row := range rows {
		id := util.UUIDToString(row.ID)
		terminal := row.Status == "done" || row.Status == "cancelled" || row.StatusCategory == "done" || row.StatusCategory == "closed"
		priority := goals.priority(id)
		if c.GoalMode == SupervisionGoalDelivery && priority.required == 0 {
			if !terminal {
				result.ExcludedIssues++
			}
			continue
		}
		fingerprints = append(fingerprints, util.UUIDToString(row.ID)+":"+row.Status+":"+row.AssigneeType.String+":"+util.UUIDToString(row.AssigneeID)+":"+util.UUIDToString(row.ParentIssueID)+":"+strconv.Itoa(int(row.Stage.Int32))+":"+strconv.FormatBool(row.DependencyBlocked)+":"+strconv.FormatBool(row.TriageState.Valid)+":"+strconv.FormatBool(row.ParksAgent)+":"+row.LastRunStatus+":"+strconv.Itoa(int(row.ConsecutiveFailures))+":"+strconv.Itoa(int(row.DownstreamCount)))
		if terminal {
			continue
		}
		age := int64(now.Sub(row.CreatedAt.Time).Seconds())
		if age < 0 {
			age = 0
		}
		item := SupervisionIssue{ID: id, RequiredDeliveries: priority.required, DeliveryDueDate: priority.due, Identifier: prefix + "-" + strconv.Itoa(int(row.Number)), Title: row.Title, Status: row.Status, Revision: row.Revision, AssigneeType: row.AssigneeType.String, AssigneeID: util.UUIDToPtr(row.AssigneeID), ActiveRuns: row.ActiveRuns, AgeSeconds: age}
		item.DownstreamCount = row.DownstreamCount
		item.ConsecutiveFailures = row.ConsecutiveFailures
		switch {
		case row.ActiveRuns > 0:
			item.Category = "executing"
			result.Counts.Executing++
		case row.TriageState.Valid || row.Status == "triage":
			item.Category = "paused"
			item.Reason = "triage"
			result.Counts.Paused++
		case row.ParksAgent && row.Status != "backlog":
			item.Category = "paused"
			item.Reason = "status_not_ready"
			result.Counts.Paused++
		case goals.required[id].Phase == "acceptance":
			item.Category = "paused"
			item.Reason = "awaiting_acceptance"
			result.Counts.Paused++
		case row.Status == "in_review":
			item.Category = "review"
			result.Counts.Review++
			result.Actionable++
		case row.DependencyBlocked:
			item.Category = "blocked"
			item.Reason = "dependency"
			result.Counts.Blocked++
		case row.Status == "blocked":
			item.Category = "blocked"
			item.Reason = "explicit_block"
			result.Counts.Blocked++
			result.Actionable++
		case row.Status == "backlog":
			item.Category = "paused"
			item.Reason = "explicit_backlog"
			result.Counts.Paused++
		case !row.AssigneeID.Valid:
			item.Category = "unassigned"
			item.Reason = "missing_assignee"
			result.Counts.Unassigned++
			result.Actionable++
		case row.LastRunStatus == "failed" || (row.StatusCategory == "started" && now.Sub(row.UpdatedAt.Time) >= time.Duration(c.StaleAfterSeconds)*time.Second):
			item.Category = "stalled"
			item.Reason = "no_active_run"
			result.Counts.Stalled++
			result.Actionable++
		case ready[row.Status]:
			item.Category = "ready"
			result.Counts.Ready++
			result.Actionable++
			if age > result.OldestReadySeconds {
				result.OldestReadySeconds = age
			}
		default:
			item.Category = "paused"
			item.Reason = "status_not_ready"
			result.Counts.Paused++
		}
		result.Issues = append(result.Issues, item)
	}
	sort.SliceStable(result.Issues, func(i, j int) bool {
		left, right := result.Issues[i], result.Issues[j]
		if left.RequiredDeliveries != right.RequiredDeliveries {
			return left.RequiredDeliveries > right.RequiredDeliveries
		}
		if left.DeliveryDueDate != right.DeliveryDueDate {
			return left.DeliveryDueDate < right.DeliveryDueDate
		}
		if left.DownstreamCount != right.DownstreamCount {
			return left.DownstreamCount > right.DownstreamCount
		}
		if left.ConsecutiveFailures != right.ConsecutiveFailures {
			return left.ConsecutiveFailures > right.ConsecutiveFailures
		}
		overdueUnassigned := func(item SupervisionIssue) bool {
			return item.Category == "unassigned" && item.AgeSeconds >= int64(c.StaleAfterSeconds)
		}
		return overdueUnassigned(left) && !overdueUnassigned(right)
	})
	sort.Strings(fingerprints)
	payload, _ := json.Marshal(fingerprints)
	hash := sha256.Sum256(payload)
	result.Fingerprint = hex.EncodeToString(hash[:])
	return result
}

type ProjectSupervisionAction struct {
	IssueID      string `json:"issue_id"`
	Revision     int64  `json:"revision"`
	Kind         string `json:"kind"`
	AssigneeType string `json:"assignee_type,omitempty"`
	AssigneeID   string `json:"assignee_id,omitempty"`
	Reason       string `json:"reason,omitempty"`
}
type ProjectSupervisionReport struct {
	TaskID         string `json:"task_id"`
	CheckedVersion int64  `json:"checked_version"`
	Decision       string `json:"decision"`
	Summary        string `json:"summary"`
	WaitReason     string `json:"wait_reason,omitempty"`
}
