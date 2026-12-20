package service

import (
	"context"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

var (
	ErrExecutionSquadUnavailable = errors.New("squad not found in workspace")
	ErrExecutionAgentProject     = errors.New("agent is not available for this project")
	ErrExecutionSquadProject     = errors.New("squad is not available for this project")
	ErrExecutionAgentSquad       = errors.New("agent is not a member of this squad")
)

// ValidateExecutionScope is shared by the session, enqueue and claim paths.
// A membership preview must never grant or deny execution.
func ValidateExecutionScope(ctx context.Context, q *db.Queries, workspaceID, agentID, projectID, squadID pgtype.UUID) error {
	return validateExecutionScope(ctx, q, workspaceID, agentID, projectID, squadID, false)
}

// Chat sessions may retain a historical empty project. Before a new message,
// membership change or task start, check that an empty scope is still allowed.
// With a null project the allow-list predicates only match unrestricted agents
// and squads. Hidden bindings therefore never broaden access.
func ValidateChatExecutionScope(ctx context.Context, q *db.Queries, workspaceID, agentID, projectID, squadID pgtype.UUID) error {
	return validateExecutionScope(ctx, q, workspaceID, agentID, projectID, squadID, true)
}

func validateExecutionScope(ctx context.Context, q *db.Queries, workspaceID, agentID, projectID, squadID pgtype.UUID, chat bool) error {
	if chat || projectID.Valid {
		allowed, err := q.AgentMayUseProject(ctx, db.AgentMayUseProjectParams{LeadID: agentID, ID: projectID})
		if err != nil {
			return fmt.Errorf("check agent project scope: %w", err)
		}
		if !allowed.Valid || !allowed.Bool {
			return ErrExecutionAgentProject
		}
	}
	if !squadID.Valid {
		return nil
	}
	squad, err := q.GetSquadInWorkspace(ctx, db.GetSquadInWorkspaceParams{ID: squadID, WorkspaceID: workspaceID})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrExecutionSquadUnavailable
		}
		return fmt.Errorf("load squad: %w", err)
	}
	if squad.ArchivedAt.Valid {
		return ErrExecutionSquadUnavailable
	}
	members, err := q.ListSquadMembers(ctx, squad.ID)
	if err != nil {
		return fmt.Errorf("load squad members: %w", err)
	}
	inSquad := squad.LeaderID == agentID
	for _, member := range members {
		if member.MemberType == "agent" && member.MemberID == agentID {
			inSquad = true
			break
		}
	}
	if !inSquad {
		return ErrExecutionAgentSquad
	}
	if chat || projectID.Valid {
		allowed, err := q.SquadMayUseProject(ctx, db.SquadMayUseProjectParams{SquadID: squadID, ProjectID: projectID})
		if err != nil {
			return fmt.Errorf("check squad project scope: %w", err)
		}
		if !allowed.Valid || !allowed.Bool {
			return ErrExecutionSquadProject
		}
	}
	return nil
}
