package service

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// Keep ordinary issue runs independent of automatic work. The task context
// records the exact authorization that released a supervised issue, without
// turning the issue run into a project coordination run.
type supervisionIssueContext struct {
	ProjectID      string `json:"supervision_project_id"`
	PolicyRevision int64  `json:"supervision_policy_revision"`
	IssueRevision  int64  `json:"supervision_issue_revision"`
	Action         string `json:"supervision_action"`
}

func createSupervisedIssueTask(ctx context.Context, q *db.Queries, policy db.ProjectSupervision, issue db.Issue, action string, params db.CreateAgentTaskParams) (db.AgentTaskQueue, error) {
	task, err := q.CreateAgentTask(ctx, params)
	if err != nil {
		return task, err
	}
	patch, err := json.Marshal(supervisionIssueContext{ProjectID: util.UUIDToString(issue.ProjectID), PolicyRevision: policy.Revision, IssueRevision: issue.Revision, Action: action})
	if err != nil {
		return task, err
	}
	return q.SetTaskProjectContext(ctx, db.SetTaskProjectContextParams{ID: task.ID, ContextPatch: patch})
}

func checkSupervisedIssue(ctx context.Context, q *db.Queries, project db.Project, task db.AgentTaskQueue, run supervisionIssueContext, row db.ProjectSupervision, config ProjectSupervisionConfig, legacy bool) error {
	if run.ProjectID != util.UUIDToString(project.ID) || run.PolicyRevision != row.Revision || task.OriginatorUserID != row.ConfiguredBy {
		return ErrProjectSupervisionForbidden
	}
	issue, err := q.GetIssueInWorkspace(ctx, db.GetIssueInWorkspaceParams{WorkspaceID: project.WorkspaceID, ID: task.IssueID})
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrProjectSupervisionForbidden
	}
	if err != nil {
		return err
	}
	if issue.ProjectID != project.ID || (!legacy && issue.Revision != run.IssueRevision) {
		return ErrProjectSupervisionForbidden
	}
	allowed, err := supervisionStatusAllowsWork(ctx, q, issue, false)
	if err != nil {
		return err
	}
	if !allowed {
		return ErrProjectSupervisionForbidden
	}
	if run.Action != "delegate_review" {
		if task.SquadID.Valid {
			if issue.AssigneeType.String != "squad" || issue.AssigneeID != task.SquadID {
				return ErrProjectSupervisionForbidden
			}
			squad, err := q.GetSquadInWorkspace(ctx, db.GetSquadInWorkspaceParams{ID: task.SquadID, WorkspaceID: project.WorkspaceID})
			if errors.Is(err, pgx.ErrNoRows) {
				return ErrProjectSupervisionForbidden
			}
			if err != nil {
				return err
			}
			if squad.ArchivedAt.Valid || squad.LeaderID != task.AgentID {
				return ErrProjectSupervisionForbidden
			}
		} else if issue.AssigneeType.String != "agent" || issue.AssigneeID != task.AgentID {
			return ErrProjectSupervisionForbidden
		}
	}
	evidence, err := q.GetSupervisionIssueEvidence(ctx, issue.ID)
	if err != nil {
		return err
	}
	if evidence.DependencyBlocked {
		return ErrProjectSupervisionForbidden
	}
	pending, err := q.HasPendingProgressHumanRequest(ctx, db.HasPendingProgressHumanRequestParams{WorkspaceID: issue.WorkspaceID, IssueID: issue.ID})
	if err != nil {
		return err
	}
	if pending {
		return ErrProjectSupervisionForbidden
	}
	if config.GoalMode == SupervisionGoalDelivery {
		goals, err := loadDeliveryGoals(ctx, q, project, nil)
		if err != nil {
			return err
		}
		return goals.checkIssue(ctx, q, project, issue)
	}
	return nil
}

type supervisionSource struct {
	coordination ProjectCoordinationContext
	run          supervisionIssueContext
	coordinator  bool
	legacy       bool
}

func supervisionSourceOf(task db.AgentTaskQueue) supervisionSource {
	var source supervisionSource
	if task.IssueID.Valid {
		if len(task.Context) > 0 {
			_ = json.Unmarshal(task.Context, &source.run)
		}
		// Earlier delegated runs have only the parent coordinator's stamp.
		source.legacy = source.run.ProjectID == "" && task.TriggerEvidenceKind.String == ProjectSupervisionContextType
	} else if !task.ChatSessionID.Valid {
		source.coordination, source.coordinator = ProjectCoordination(task)
	}
	return source
}

func (source supervisionSource) managed() bool {
	return source.coordinator || source.legacy || source.run.ProjectID != ""
}

func (s *TaskService) checkProjectAdmission(ctx context.Context, q *db.Queries, task db.AgentTaskQueue) error {
	return s.checkProjectTask(ctx, q, task, supervisionSourceOf(task), true)
}

// The caller holds the task. Claims also own an agent row. Start and
// redelivery do not acquire an agent lock or reserve another execution slot.
// The nonblocking project fence avoids waiting behind a controller that
// needs this task or agent.
func (s *TaskService) checkProjectTask(ctx context.Context, q *db.Queries, task db.AgentTaskQueue, source supervisionSource, admission bool) error {
	managed := source.managed()
	if !admission && !managed {
		return nil
	}
	coordination, coordinator, run, legacy := source.coordination, source.coordinator, source.run, source.legacy
	projectID, err := q.GetAgentTaskProjectID(ctx, task.ID)
	if err != nil {
		return err
	}
	if !projectID.Valid {
		if managed {
			return ErrProjectSupervisionForbidden
		}
		return nil
	}
	agent, err := q.GetAgent(ctx, task.AgentID)
	if managed && errors.Is(err, pgx.ErrNoRows) {
		return ErrProjectSupervisionForbidden
	}
	if err != nil {
		return err
	}
	if _, err := q.TryLockSupervisionWorkspace(ctx, agent.WorkspaceID); err != nil {
		return ErrProjectExecutionCapacity
	}
	locked, err := q.TryProjectSupervisionLock(ctx, util.UUIDToString(projectID))
	if err != nil {
		return err
	}
	if !locked {
		return ErrProjectExecutionCapacity
	}
	row, err := q.LockProjectSupervision(ctx, db.LockProjectSupervisionParams{ProjectID: projectID, WorkspaceID: agent.WorkspaceID})
	if errors.Is(err, pgx.ErrNoRows) {
		if managed {
			return ErrProjectSupervisionForbidden
		}
		return nil
	}
	if err != nil {
		return err
	}
	if !row.Enabled {
		if managed {
			return ErrProjectSupervisionForbidden
		}
		return nil
	}
	config, err := supervisionConfig(row.Config)
	if err != nil {
		return err
	}
	project, err := q.GetProjectInWorkspace(ctx, db.GetProjectInWorkspaceParams{ID: projectID, WorkspaceID: agent.WorkspaceID})
	if managed && errors.Is(err, pgx.ErrNoRows) {
		return ErrProjectSupervisionForbidden
	}
	if err != nil {
		return err
	}
	if project.Status != "in_progress" {
		if managed && !admission {
			return ErrProjectSupervisionForbidden
		}
		return ErrProjectExecutionCapacity
	}
	if managed {
		if agent.ArchivedAt.Valid || agent.RuntimeID != task.RuntimeID {
			return ErrProjectSupervisionForbidden
		}
		reason, err := supervisionAuthority(ctx, q, project, agent, row.ConfiguredBy)
		if err != nil {
			return err
		}
		if reason != "" {
			return ErrProjectSupervisionForbidden
		}
		if coordinator {
			if coordination.PolicyRevision != row.Revision || coordination.RequesterID != util.UUIDToString(row.ConfiguredBy) || task.OriginatorUserID != row.ConfiguredBy || project.LeadID != task.AgentID || project.LeadType.String != "agent" || coordination.WorkspaceID != util.UUIDToString(agent.WorkspaceID) || coordination.ProjectID != util.UUIDToString(projectID) || task.ID != row.LastTaskID {
				return ErrProjectSupervisionForbidden
			}
			if config.GoalMode == SupervisionGoalDelivery {
				goals, err := loadDeliveryGoals(ctx, q, project, nil)
				if err != nil {
					return err
				}
				var current ProjectSupervisionSnapshot
				goals.describe(&current, config.GoalMode)
				if current.deliveryStopped() {
					return ErrProjectSupervisionForbidden
				}
			}
		} else if legacy {
			if !task.DelegatedFromTaskID.Valid || task.TriggerEvidenceRefID != project.ID || task.OriginatorUserID != row.ConfiguredBy || config.GoalMode == SupervisionGoalDelivery {
				return ErrProjectSupervisionForbidden
			}
			parent, err := q.GetAgentTask(ctx, task.DelegatedFromTaskID)
			if errors.Is(err, pgx.ErrNoRows) {
				return ErrProjectSupervisionForbidden
			}
			if err != nil {
				return err
			}
			authorization, ok := ProjectCoordination(parent)
			if !ok || authorization.PolicyRevision != row.Revision || authorization.ProjectID != util.UUIDToString(project.ID) || authorization.WorkspaceID != util.UUIDToString(project.WorkspaceID) {
				return ErrProjectSupervisionForbidden
			}
			run.ProjectID, run.PolicyRevision = authorization.ProjectID, authorization.PolicyRevision
			if strings.HasPrefix(task.HandoffNote.String, "delegate_review:") {
				run.Action = "delegate_review"
			}
		}
		if !coordinator {
			if err := checkSupervisedIssue(ctx, q, project, task, run, row, config, legacy); err != nil {
				return err
			}
		}
		if err := s.validateTaskExecutionScope(ctx, agent.WorkspaceID, agent.ID, projectID, task.SquadID); err != nil {
			if errors.Is(err, ErrExecutionAgentProject) || errors.Is(err, ErrExecutionSquadProject) || errors.Is(err, ErrExecutionSquadUnavailable) || errors.Is(err, ErrExecutionAgentSquad) {
				return ErrProjectSupervisionForbidden
			}
			return err
		}
	}
	if !admission {
		return nil
	}
	runtime, err := q.GetSupervisionAgentRuntime(ctx, db.GetSupervisionAgentRuntimeParams{ID: task.RuntimeID, WorkspaceID: agent.WorkspaceID})
	if err != nil {
		return err
	}
	var metadata struct {
		ExecutionSlots int `json:"execution_slots"`
	}
	if json.Unmarshal(runtime.Metadata, &metadata) == nil && metadata.ExecutionSlots > 0 {
		key := util.UUIDToString(task.RuntimeID)
		if runtime.DaemonID.Valid {
			key = runtime.DaemonID.String + ":" + util.UUIDToString(runtime.OwnerID)
		}
		locked, err := q.TryProjectSupervisionLock(ctx, "runtime:"+key)
		if err != nil {
			return err
		}
		if !locked {
			return ErrProjectExecutionCapacity
		}
		count, err := q.CountDaemonSupervisionReservations(ctx, db.CountDaemonSupervisionReservationsParams{ID: task.RuntimeID, Statuses: []string{"dispatched", "running", "waiting_local_directory"}, ExcludeID: task.ID})
		if err != nil {
			return err
		}
		if count >= int64(metadata.ExecutionSlots) {
			return ErrProjectExecutionCapacity
		}
	}
	if coordinator {
		return nil
	}
	count, err := q.CountProjectExecutionRuns(ctx, db.CountProjectExecutionRunsParams{ProjectID: projectID, WorkspaceID: agent.WorkspaceID, Statuses: []string{"dispatched", "running", "waiting_local_directory"}, ExcludeID: task.ID})
	if err != nil {
		return err
	}
	if count >= int64(config.MaxInFlight) {
		return ErrProjectExecutionCapacity
	}
	return nil
}

// A nil generation identifies the queued task restored by a rejected claim's
// rollback. A later dispatch or successful start owns its own decision.
func (s *TaskService) cancelRejectedSupervision(ctx context.Context, id pgtype.UUID, fence *ClaimGenerationFence) error {
	if fence != nil {
		fence.includeWaiting = true
	}
	_, err := s.CancelTaskWithResult(ctx, id, CancelTaskOptions{
		ClientSupportsDraftRestore: true, ClaimGeneration: fence, beforeDispatchOnly: fence == nil,
		ErrorMessage: "project supervision scope changed before start", FailureReason: "scope_changed",
	})
	if errors.Is(err, ErrClaimGenerationSuperseded) {
		return nil
	}
	return err
}

func (s *TaskService) rejectSupervisionStart(ctx context.Context, task db.AgentTaskQueue) error {
	if err := s.cancelRejectedSupervision(ctx, task.ID, claimGenerationOf(task)); err != nil {
		return err
	}
	// The daemon already understands a stale, no-longer-startable claim.
	return errors.Join(ErrProjectSupervisionForbidden, pgx.ErrNoRows)
}

// Recovery already refreshed dispatched_at. Re-read only supervised claims,
// leaving the ordinary batch path free of per-task queries. Never discard
// other committed deliveries if a single project cannot be checked.
func (s *TaskService) allowSupervisionRedelivery(ctx context.Context, task db.AgentTaskQueue) bool {
	source := supervisionSourceOf(task)
	if !source.managed() {
		return true
	}
	err := s.runInTx(ctx, func(q *db.Queries) error {
		current, err := q.LockAgentTaskStartClaim(ctx, db.LockAgentTaskStartClaimParams{ID: task.ID, RuntimeID: task.RuntimeID, DispatchedAt: task.DispatchedAt})
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrClaimGenerationSuperseded
		}
		if err != nil {
			return err
		}
		if current.Status != "dispatched" || current.StartedAt.Valid {
			return ErrClaimGenerationSuperseded
		}
		return s.checkProjectTask(ctx, q, current, source, false)
	})
	if err == nil {
		return true
	}
	if errors.Is(err, ErrProjectSupervisionForbidden) {
		err = s.cancelRejectedSupervision(ctx, task.ID, claimGenerationOf(task))
	}
	if err != nil && !errors.Is(err, ErrClaimGenerationSuperseded) {
		slog.Warn("project supervision redelivery deferred", "task_id", util.UUIDToString(task.ID), "error", err)
	}
	return false
}
