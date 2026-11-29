package handler

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

func (h *Handler) trashWorkspaceHandoffSource(w http.ResponseWriter, ctx context.Context, move workspaceHandoffMove) {
	mutation := move.mutation
	row, err := h.admitWorkspaceFileOperation(ctx, mutation.directory, mutation.command)
	if err != nil {
		writeWorkspaceFileCoordinationError(w, err)
		return
	}
	if row.State != "pending" || row.DispatchStarted {
		h.writeWorkspaceHandoffTrashReceipt(w, ctx, move, row)
		return
	}
	mutation.admission = row
	mutation.command.FileOperationID = uuidToString(row.ID)
	row, err = h.markWorkspaceFileDispatch(ctx, mutation)
	if errors.Is(err, errWorkspaceFileOperationUnknown) || (err == nil && row.State != "pending") {
		h.writeWorkspaceHandoffTrashReceipt(w, ctx, move, row)
		return
	}
	if err != nil {
		writeWorkspaceHandoffResponse(w, move.row, err)
		return
	}
	command := mutation.command
	command.Action = move.sides.source.peerAction(protocol.WorkspaceVerifiedHandoffTrash, protocol.WorkspaceVerifiedFolderHandoffTrash)
	physical, relayErr := h.relayWorkspaceFileCommand(ctx, command)
	settle, stop := context.WithTimeout(context.WithoutCancel(ctx), workspaceHandoffControlTTL)
	defer stop()
	if relayErr == nil {
		if _, err := h.completeWorkspaceFileOperation(settle, mutation, physical); err == nil {
			row, err := h.Queries.GetWorkspaceFileOperation(settle, db.GetWorkspaceFileOperationParams{WorkspaceID: move.row.WorkspaceID, ID: row.ID})
			if err == nil {
				h.writeWorkspaceHandoffTrashReceipt(w, settle, move, row)
				return
			}
		}
	}
	h.writeWorkspaceHandoffMoveOutcome(w, settle, move.row, workspaceHandoffUnknown)
}

func (h *Handler) writeWorkspaceHandoffTrashReceipt(w http.ResponseWriter, ctx context.Context, move workspaceHandoffMove, record db.WorkspaceFileOperation) {
	command := move.mutation.command
	if !matchesWorkspaceHandoffTrash(record, move.row.ActorID, move.mutation.directory.key, command) {
		writeWorkspaceHandoffMoveConflict(w, move.row, "workspace_handoff_source_operation_mismatch")
		return
	}
	switch record.State {
	case "rejected":
		writeWorkspaceHandoffMoveConflict(w, move.row, "workspace_handoff_source_rejected")
		return
	case "completed":
		if verifiedWorkspaceHandoffTrash(record, command) {
			h.writeWorkspaceHandoffMoveOutcome(w, ctx, move.row, workspaceHandoffMoved)
			return
		}
	}
	h.writeWorkspaceHandoffMoveOutcome(w, ctx, move.row, workspaceHandoffUnknown)
}

func matchesWorkspaceHandoffTrash(record db.WorkspaceFileOperation, actor pgtype.UUID, directoryKey string, command protocol.LocalReviewCommand) bool {
	var operation protocol.WorkspaceFileOperation
	return record.ActorID == actor && record.DirectoryKey == directoryKey &&
		json.Unmarshal(record.Operation, &operation) == nil && operation == *command.FileOperation
}

func verifiedWorkspaceHandoffTrash(record db.WorkspaceFileOperation, command protocol.LocalReviewCommand) bool {
	result, err := completedWorkspaceFileResult(record)
	if err != nil {
		return false
	}
	command.FileOperationID = uuidToString(record.ID)
	_, err = protocol.ParseWorkspaceFileReceipt(command, result)
	return err == nil
}

func (h *Handler) recoverWorkspaceHandoffMove(ctx context.Context, row db.WorkspaceHandoff, sides workspaceHandoffSides) (db.WorkspaceHandoff, error) {
	var metadata workspaceHandoffMoveMetadata
	if err := json.Unmarshal(row.DestinationBinding, &metadata); err != nil || metadata.MoveState == workspaceHandoffMoved {
		return row, nil
	}
	digest := workspaceHandoffMoveDigest(sides, metadata)
	if !protocol.ValidWorkspaceFileSHA256(digest) || sides.source.FileID == "" || sides.sourcePhysicalKey == "" ||
		(sides.source.sourceIsDirectory() && !sides.source.PrepareFolderMove) {
		return row, nil
	}
	command := workspaceHandoffTrashCommand(row, sides.source, digest)
	record, err := h.Queries.GetWorkspaceFileOperationByCommand(ctx, db.GetWorkspaceFileOperationByCommandParams{
		WorkspaceID: row.WorkspaceID, PhysicalKey: sides.sourcePhysicalKey, CommandID: command.CommandID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return row, nil
	}
	if err != nil {
		return row, err
	}
	if record.State != "completed" || !matchesWorkspaceHandoffTrash(record, row.ActorID, sides.source.DirectoryKey, command) ||
		!verifiedWorkspaceHandoffTrash(record, command) {
		return row, nil
	}
	// The source receipt may have committed before an interrupted summary write.
	return h.settleWorkspaceHandoffMoveOutcome(ctx, row, workspaceHandoffMoved)
}

func (h *Handler) writeWorkspaceHandoffMoveOutcome(w http.ResponseWriter, ctx context.Context, row db.WorkspaceHandoff, state string) {
	settled, err := h.settleWorkspaceHandoffMoveOutcome(ctx, row, state)
	writeWorkspaceHandoffResponse(w, settled, err)
}

func (h *Handler) settleWorkspaceHandoffMoveOutcome(ctx context.Context, row db.WorkspaceHandoff, state string) (db.WorkspaceHandoff, error) {
	settled, err := h.Queries.SetWorkspaceHandoffMoveOutcome(ctx, db.SetWorkspaceHandoffMoveOutcomeParams{
		WorkspaceID: row.WorkspaceID, ActorID: row.ActorID, ID: row.ID, MoveState: state,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		settled, err = h.Queries.GetWorkspaceHandoff(ctx, db.GetWorkspaceHandoffParams{WorkspaceID: row.WorkspaceID, ActorID: row.ActorID, ID: row.ID})
	}
	return settled, err
}
