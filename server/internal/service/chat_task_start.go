package service

import (
	"context"
	"encoding/json"
	"errors"
	"strings"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/multica-ai/multica/server/pkg/taskfailure"
)

var ErrChatTaskScopeChanged = errors.New("the chat project or squad changed after this message was queued. Send it again in the intended chat context")

type expectedChatRuntimeKey struct{}

// WithExpectedChatRuntime binds a composer with a visible runtime to that
// machine. Older callers keep following a rebind queued before their send.
func WithExpectedChatRuntime(ctx context.Context, runtimeID pgtype.UUID) context.Context {
	return context.WithValue(ctx, expectedChatRuntimeKey{}, runtimeID)
}

// ChatTaskProjectScopeMatches compares the immutable project snapshot
// stamped into a chat task with the session's current project. Legacy claims
// can use current project metadata if the snapshot field was never recorded.
// A recorded null is the unbound scope. Resume never treats a missing field as
// a match for a bound project.
func ChatTaskProjectScopeMatches(task db.AgentTaskQueue, projectID pgtype.UUID, allowLegacy bool) bool {
	var contextData struct {
		ProjectID json.RawMessage `json:"project_id"`
	}
	if len(task.Context) != 0 {
		if err := json.Unmarshal(task.Context, &contextData); err != nil {
			return false
		}
	}
	if len(contextData.ProjectID) == 0 {
		return allowLegacy || !projectID.Valid
	}
	var snapshot string
	if err := json.Unmarshal(contextData.ProjectID, &snapshot); err != nil {
		return false
	}
	snapshot = strings.TrimSpace(snapshot)
	if snapshot == "" {
		return !projectID.Valid
	}
	parsed, err := util.ParseUUID(snapshot)
	return err == nil && parsed == projectID
}

// ChatTaskExecutionScopeMatches compares the project and squad carried by the task.
func ChatTaskExecutionScopeMatches(task db.AgentTaskQueue, chat db.ChatSession, allowLegacy bool) bool {
	return ChatTaskProjectScopeMatches(task, chat.ProjectID, allowLegacy) && task.SquadID == chat.SquadID
}

// checkChatTaskStartScope runs with the chat row locked before the task so
// the project switch and the running transition have a defined order.
func checkChatTaskStartScope(ctx context.Context, q *db.Queries, task db.AgentTaskQueue) error {
	if !task.ChatSessionID.Valid {
		return nil
	}
	chat, err := q.GetChatSession(ctx, task.ChatSessionID)
	if err != nil {
		return err
	}
	if chat.Status != "active" || !ChatTaskExecutionScopeMatches(task, chat, true) {
		return ErrChatTaskScopeChanged
	}
	if chat.Kind == "group" {
		if err := checkGroupChatStart(ctx, q, chat, task); err != nil {
			return err
		}
		if task.AgentID == chat.AgentID {
			return nil
		}
	}
	err = ValidateChatExecutionScope(ctx, q, chat.WorkspaceID, chat.AgentID, chat.ProjectID, chat.SquadID)
	if errors.Is(err, ErrExecutionSquadUnavailable) || errors.Is(err, ErrExecutionAgentProject) ||
		errors.Is(err, ErrExecutionSquadProject) || errors.Is(err, ErrExecutionAgentSquad) {
		return ErrChatTaskScopeChanged
	}
	return err
}

// FailUnstartedChatClaim settles only the rejected delivery, never a reclaim
// or a task that won a concurrent start.
func (s *TaskService) FailUnstartedChatClaim(ctx context.Context, claim db.LockAgentTaskStartClaimParams) error {
	_, _, err := s.failTaskWithTransition(ctx, claim.ID, protocol.TaskFailRequest{
		Error:         ErrChatTaskScopeChanged.Error(),
		FailureReason: taskfailure.ReasonInvalidTaskIdentity.String(),
	}, nil, &claim)
	return err
}
