package service

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func groupTaskPhase(task db.AgentTaskQueue) string {
	if !task.ChatSessionID.Valid || !task.ChatInputTaskID.Valid || !bytes.Contains(task.Context, []byte("group_collaboration")) {
		return ""
	}
	var fields struct {
		Group struct {
			Phase string `json:"phase"`
		} `json:"group_collaboration"`
	}
	if json.Unmarshal(task.Context, &fields) != nil {
		return ""
	}
	return fields.Group.Phase
}

// Record the decision in the terminal transaction. A batch failure makes
// its retry decision after commit, and must keep the specialist barrier
// closed until that decision has been durably applied.
func recordGroupTransition(ctx context.Context, q *db.Queries, task db.AgentTaskQueue, batch bool) error {
	phase := groupTaskPhase(task)
	if phase == "" {
		return nil
	}
	retry := batch && task.Status == "failed" && retryEligible(task.FailureReason.String, task)
	if !retry && phase != "specialist" && !(phase == "lead_plan" && task.Status == "completed") {
		return nil
	}
	return q.RecordGroupChatTransition(ctx, db.RecordGroupChatTransitionParams{TaskID: task.ID, RetryPending: retry})
}

// advanceGroupBatch owns post-commit receipt cleanup. The stage decision
// itself can also run independently when replaying a terminal event.
func (s *TaskService) advanceGroupBatch(ctx context.Context, tasks []db.AgentTaskQueue) {
	type key struct {
		session, input pgtype.UUID
		phase          string
	}
	type batch struct {
		source db.AgentTaskQueue
		ids    []pgtype.UUID
	}
	groups := make(map[key]*batch)
	for _, task := range tasks {
		phase := groupTaskPhase(task)
		if phase == "" {
			continue
		}
		k := key{task.ChatSessionID, task.ChatInputTaskID, phase}
		if groups[k] == nil {
			groups[k] = &batch{source: task}
		}
		if phase == "lead_plan" && task.Status == "completed" {
			groups[k].source = task
		}
		groups[k].ids = append(groups[k].ids, task.ID)
	}
	for _, group := range groups {
		err := s.maybeAdvanceGroupCollaboration(ctx, group.source)
		// Deleted or out-of-scope turns cannot be revived by a later sweep.
		if err != nil && !errors.Is(err, pgx.ErrNoRows) && !errors.Is(err, ErrChatTaskScopeChanged) &&
			!errors.Is(err, ErrGroupAgentUnavailable) && !errors.Is(err, ErrProjectAccessDenied) &&
			!errors.Is(err, ErrExecutionAgentProject) && !errors.Is(err, ErrExecutionAgentSquad) &&
			!errors.Is(err, ErrExecutionSquadProject) && !errors.Is(err, ErrExecutionSquadUnavailable) {
			slog.Warn("group chat: advancement deferred", "error", err)
			continue
		}
		if err := s.Queries.RetireGroupChatTransitions(ctx, group.ids); err != nil {
			slog.Warn("group chat: retire transitions", "error", err)
		}
	}
}

func (s *TaskService) finishGroupRetry(ctx context.Context, task db.AgentTaskQueue, retryErr error) bool {
	if groupTaskPhase(task) == "" {
		return true
	}
	if retryErr == nil {
		retryErr = s.Queries.FinishGroupChatRetryDecision(ctx, task.ID)
	}
	if retryErr != nil {
		slog.Warn("group chat: retry decision deferred", "error", retryErr)
		return false
	}
	return true
}

// RecoverGroupChatTransitions replays missed post-commit work. The session
// lock fences both retry creation and stage dispatch against a live callback.
func (s *TaskService) RecoverGroupChatTransitions(ctx context.Context, limit int32) error {
	rows, err := s.Queries.ClaimGroupChatTransitions(ctx, limit)
	if err != nil {
		return err
	}
	tasks := make([]db.AgentTaskQueue, 0, len(rows))
	for _, row := range rows {
		task, err := s.Queries.GetAgentTask(ctx, row.TaskID)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		// Task GC or chat deletion can remove the owner after settlement.
		if errors.Is(err, pgx.ErrNoRows) || groupTaskPhase(task) == "" {
			if err = s.Queries.FinishGroupChatRetryDecision(ctx, row.TaskID); err != nil {
				return err
			}
			if err = s.Queries.RetireGroupChatTransitions(ctx, []pgtype.UUID{row.TaskID}); err != nil {
				return err
			}
			continue
		}
		if row.RetryPending {
			_, retryErr := s.MaybeRetryFailedTask(ctx, task)
			if !s.finishGroupRetry(ctx, task, retryErr) {
				continue
			}
		}
		tasks = append(tasks, task)
	}
	s.advanceGroupBatch(ctx, tasks)
	return nil
}

// Keep the original per-stage share for the next member or synthesis.
// A retry only inherits the unspent fraction of its own stage.
func createRetryWithGroupBudget(ctx context.Context, q *db.Queries, task db.AgentTaskQueue, params db.CreateRetryTaskParams) (db.AgentTaskQueue, error) {
	if groupTaskPhase(task) != "" {
		var fields map[string]json.RawMessage
		if err := json.Unmarshal(task.Context, &fields); err != nil {
			return db.AgentTaskQueue{}, err
		}
		if raw, ok := fields["autonomy_policy"]; ok {
			var policy ChatAutonomyPolicy
			if err := json.Unmarshal(raw, &policy); err != nil {
				return db.AgentTaskQueue{}, err
			}
			if policy.Mode == "autonomous" {
				usage, err := q.GetTaskUsage(ctx, task.ID)
				if err != nil {
					return db.AgentTaskQueue{}, fmt.Errorf("group retry usage: %w", err)
				}
				remaining, allowed := remainingGroupBudget(task, policy, usage)
				if !allowed {
					return db.AgentTaskQueue{}, pgx.ErrNoRows
				}
				if remaining != policy {
					if _, ok := fields["group_stage_policy"]; !ok {
						fields["group_stage_policy"] = raw
					}
					fields["autonomy_policy"], err = json.Marshal(remaining)
					if err != nil {
						return db.AgentTaskQueue{}, err
					}
					params.RetryContext, err = json.Marshal(fields)
					if err != nil {
						return db.AgentTaskQueue{}, err
					}
				}
			}
		}
	}
	return q.CreateRetryTask(ctx, params)
}

func remainingGroupBudget(task db.AgentTaskQueue, p ChatAutonomyPolicy, usage []db.TaskUsage) (ChatAutonomyPolicy, bool) {
	if p.MaxDurationSeconds > 0 && task.StartedAt.Valid {
		if !task.CompletedAt.Valid {
			return p, false
		}
		elapsed := task.CompletedAt.Time.Sub(task.StartedAt.Time)
		if elapsed > 0 {
			p.MaxDurationSeconds -= int((elapsed-1)/time.Second) + 1
			if p.MaxDurationSeconds <= 0 {
				return p, false
			}
		}
	}
	for _, u := range usage {
		if p.MaxCostUSDTicks > 0 {
			if !u.CostUsdTicks.Valid || u.CostUsdTicks.Int64 < 0 || u.CostUsdTicks.Int64 >= p.MaxCostUSDTicks {
				return p, false
			}
			p.MaxCostUSDTicks -= u.CostUsdTicks.Int64
		}
		if p.MaxTokenCount > 0 {
			for _, count := range []int64{u.InputTokens, u.OutputTokens, u.CacheReadTokens, u.CacheWriteTokens} {
				if count < 0 || count >= p.MaxTokenCount {
					return p, false
				}
				p.MaxTokenCount -= count
			}
		}
	}
	return p, true
}
