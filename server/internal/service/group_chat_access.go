package service

import (
	"context"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/agentinvoke"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

var ErrGroupAgentUnavailable = errors.New("group agent unavailable")

// ResolveGroupChatAgent uses the same workspace, project, squad and invocation
// checks for invitations, specialist dispatch and the final start transition.
func ResolveGroupChatAgent(ctx context.Context, q *db.Queries, chat db.ChatSession, agentID, userID pgtype.UUID) (db.Agent, error) {
	if !userID.Valid || !agentID.Valid || !chat.WorkspaceID.Valid {
		return db.Agent{}, ErrGroupAgentUnavailable
	}
	agent, err := q.GetAgentInWorkspace(ctx, db.GetAgentInWorkspaceParams{ID: agentID, WorkspaceID: chat.WorkspaceID})
	if errors.Is(err, pgx.ErrNoRows) {
		return db.Agent{}, ErrGroupAgentUnavailable
	}
	if err != nil {
		return db.Agent{}, fmt.Errorf("load group agent: %w", err)
	}
	if agent.ArchivedAt.Valid || !agentinvoke.Allowed(ctx, q, agent, "member", util.UUIDToString(userID), "", util.UUIDToString(chat.WorkspaceID)) {
		return db.Agent{}, ErrGroupAgentUnavailable
	}
	if err = guardRunProjectsAccess(ctx, q, chat.WorkspaceID, agent, userID, userID, chat.ProjectID); err != nil {
		return db.Agent{}, err
	}
	if err = ValidateChatExecutionScope(ctx, q, chat.WorkspaceID, agentID, chat.ProjectID, chat.SquadID); err != nil {
		return db.Agent{}, err
	}
	return agent, nil
}

func checkGroupChatStart(ctx context.Context, q *db.Queries, chat db.ChatSession, task db.AgentTaskQueue) error {
	if task.AgentID != chat.AgentID {
		joined, err := q.IsGroupParticipant(ctx, db.IsGroupParticipantParams{ChatSessionID: chat.ID, MemberType: "agent", MemberID: task.AgentID})
		if err != nil {
			return fmt.Errorf("check group membership: %w", err)
		}
		if !joined {
			return ErrChatTaskScopeChanged
		}
	}
	agent, err := ResolveGroupChatAgent(ctx, q, chat, task.AgentID, task.InitiatorUserID)
	if errors.Is(err, ErrGroupAgentUnavailable) || errors.Is(err, ErrProjectAccessDenied) ||
		errors.Is(err, ErrExecutionAgentProject) || errors.Is(err, ErrExecutionSquadUnavailable) ||
		errors.Is(err, ErrExecutionAgentSquad) || errors.Is(err, ErrExecutionSquadProject) {
		return ErrChatTaskScopeChanged
	}
	if err != nil {
		return err
	}
	if !agent.RuntimeID.Valid || task.RuntimeID != agent.RuntimeID {
		return ErrChatTaskScopeChanged
	}
	return nil
}
