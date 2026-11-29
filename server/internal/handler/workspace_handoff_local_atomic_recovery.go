package handler

import (
	"context"
	"time"

	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

func (h *Handler) recoverWorkspaceAtomicMove(ctx context.Context, row db.WorkspaceHandoff, sides workspaceHandoffSides) (db.WorkspaceHandoff, error) {
	probe, stop := context.WithTimeout(ctx, 2*time.Second)
	defer stop()
	command := workspaceLocalHandoffCommand(row, sides, protocol.WorkspaceLocalHandoffRecoverMove, true)
	result, err := h.runWorkspaceHandoffCommand(probe, command)
	if err != nil {
		return row, nil
	}
	outcome, receipt := classifyWorkspaceLocalHandoffResult(result, sides.source, true)
	if receipt == nil || !receipt.Moved {
		return row, nil
	}
	key := db.GetWorkspaceHandoffParams{WorkspaceID: row.WorkspaceID, ActorID: row.ActorID, ID: row.ID}
	settle, finish := context.WithTimeout(context.WithoutCancel(ctx), workspaceHandoffControlTTL)
	defer finish()
	runtime, err := h.Queries.GetAgentRuntimeForWorkspace(settle, db.GetAgentRuntimeForWorkspaceParams{
		ID: parseUUID(command.RuntimeID), WorkspaceID: row.WorkspaceID,
	})
	if err != nil || runtime.DaemonID.String != sides.source.DaemonID {
		return row, nil
	}
	return h.settleWorkspaceAtomicMoveProof(settle, runtime, workspaceAtomicMoveSettlement{
		row: row, outcome: outcome, receipt: receipt, admission: workspaceHandoffAdmission{key: key, sides: sides},
	})
}
