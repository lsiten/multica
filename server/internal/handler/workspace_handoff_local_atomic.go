package handler

import (
	"context"
	"encoding/json"
	"errors"
	"path"
	"slices"

	"github.com/jackc/pgx/v5"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

func workspaceAtomicMoveCommandID(row db.WorkspaceHandoff, side string) string {
	return "workspace-handoff-atomic:" + uuidToString(row.ID) + ":" + side
}

func reserveWorkspaceAtomicMove(ctx context.Context, q *db.Queries, row db.WorkspaceHandoff, input workspaceHandoffAdmission) error {
	directories := *input.localMove
	source, destination := directories.source, directories.destination
	if source.hostKey != destination.hostKey {
		return errWorkspaceFileUnavailable
	}
	host, err := lockWorkspaceFileHost(ctx, q, source)
	if err != nil {
		return err
	}
	for _, directory := range []workspaceFileDirectory{source, destination} {
		if err := checkWorkspaceFileRead(ctx, q, directory, host.Revision); err != nil {
			return err
		}
	}
	operation := protocol.WorkspaceFileOperation{
		Kind: protocol.WorkspaceMove, Path: input.sides.source.RelativePath,
		Destination: input.sides.destination.RelativePath, ExpectedFileID: input.sides.source.FileID,
	}
	file, err := q.GetWorkspaceFileResource(ctx, db.GetWorkspaceFileResourceParams{
		WorkspaceID: row.WorkspaceID, DirectoryKey: source.key, ID: parseUUID(operation.ExpectedFileID),
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return errWorkspaceFileUnavailable
	}
	if err != nil {
		return err
	}
	if file.State != "active" || file.RelativePath != operation.Path || file.Directory != input.sides.source.sourceIsDirectory() {
		return errWorkspaceFileUnavailable
	}
	snapshots, err := snapshotWorkspaceFilesForTarget(ctx, q, source, destination.root, operation)
	if err != nil {
		return err
	}
	resources, err := json.Marshal(snapshots)
	if err != nil {
		return err
	}
	targetKind := protocol.WorkspaceCreateFile
	if file.Directory {
		targetKind = protocol.WorkspaceCreateDirectory
	}
	for _, item := range []struct {
		side      string
		directory workspaceFileDirectory
		operation protocol.WorkspaceFileOperation
		resources []byte
	}{
		{"source", source, protocol.WorkspaceFileOperation{Kind: "handoff_move_source", Path: operation.Path}, resources},
		{"destination", destination, protocol.WorkspaceFileOperation{Kind: targetKind, Path: operation.Destination}, []byte("[]")},
	} {
		binding, err := json.Marshal(item.directory.binding)
		if err != nil {
			return err
		}
		operation, err := json.Marshal(item.operation)
		if err != nil {
			return err
		}
		if _, err := q.CreateWorkspaceFileOperation(ctx, db.CreateWorkspaceFileOperationParams{
			WorkspaceID: row.WorkspaceID, ActorID: row.ActorID, HostKey: item.directory.hostKey,
			PhysicalKey: item.directory.physicalKey, DirectoryKey: item.directory.key, RootPath: item.directory.root,
			CommandID: workspaceAtomicMoveCommandID(row, item.side), RequestHash: row.RequestHash,
			Operation: operation, BindingRef: binding, Resources: item.resources,
		}); err != nil {
			return err
		}
	}
	_, err = q.BumpWorkspaceFileHostRevision(ctx, db.BumpWorkspaceFileHostRevisionParams{WorkspaceID: row.WorkspaceID, HostKey: source.hostKey})
	return err
}

type workspaceAtomicMoveSettlement struct {
	row       db.WorkspaceHandoff
	admission workspaceHandoffAdmission
	outcome   workspaceHandoffOutcome
	receipt   *protocol.WorkspaceLocalHandoffResult
}

func (h *Handler) settleWorkspaceAtomicMove(ctx context.Context, input workspaceAtomicMoveSettlement) (db.WorkspaceHandoff, error) {
	row, outcome, receipt := input.row, input.outcome, input.receipt
	if outcome.state == workspaceHandoffUnknown {
		return h.settleWorkspaceHandoff(ctx, row, outcome)
	}
	directories := *input.admission.localMove
	tx, err := h.TxStarter.Begin(ctx)
	if err != nil {
		return row, err
	}
	defer tx.Rollback(ctx)
	q := h.Queries.WithTx(tx)
	if _, err := lockWorkspaceFileHost(ctx, q, directories.source); err != nil {
		return row, err
	}
	row, err = q.GetWorkspaceHandoffForSettlement(ctx, db.GetWorkspaceHandoffForSettlementParams(input.admission.key))
	if err != nil {
		return row, err
	}
	if row.State != workspaceHandoffStarting && (row.State != workspaceHandoffUnknown || row.ErrorCode != workspaceHandoffLocalUnknownCode) {
		return row, nil
	}
	source, err := atomicMoveReservation(ctx, q, row, directories.source, "source")
	if err != nil {
		return row, err
	}
	destination, err := atomicMoveReservation(ctx, q, row, directories.destination, "destination")
	if err != nil {
		return row, err
	}
	state := "rejected"
	if receipt != nil {
		if err := applyWorkspaceAtomicPublication(ctx, q, directories, source, input.admission.sides, *receipt); err != nil {
			return row, err
		}
		row, err = recordWorkspaceLocalHandoffReceipt(ctx, q, row, receipt)
		if err == nil && receipt.Moved {
			row, err = q.SetWorkspaceHandoffMoveOutcome(ctx, db.SetWorkspaceHandoffMoveOutcomeParams{
				WorkspaceID: row.WorkspaceID, ActorID: row.ActorID, ID: row.ID, MoveState: workspaceHandoffMoved,
			})
		}
	} else {
		row, err = q.SettleWorkspaceHandoff(ctx, db.SettleWorkspaceHandoffParams{
			WorkspaceID: row.WorkspaceID, ActorID: row.ActorID, ID: row.ID,
			State: outcome.state, ErrorCode: outcome.code, PreviousState: row.State,
		})
	}
	if err != nil {
		return row, err
	}
	if receipt != nil && receipt.Moved {
		state = "completed"
	}
	if _, err := q.FinishWorkspaceFileOperation(ctx, db.FinishWorkspaceFileOperationParams{WorkspaceID: row.WorkspaceID, ID: source.ID, State: state, Result: []byte("{}")}); err != nil {
		return row, err
	}
	if receipt != nil {
		state = "completed"
	}
	if _, err := q.FinishWorkspaceFileOperation(ctx, db.FinishWorkspaceFileOperationParams{WorkspaceID: row.WorkspaceID, ID: destination.ID, State: state, Result: []byte("{}")}); err != nil {
		return row, err
	}
	if _, err := q.BumpWorkspaceFileHostRevision(ctx, db.BumpWorkspaceFileHostRevisionParams{WorkspaceID: row.WorkspaceID, HostKey: directories.source.hostKey}); err != nil {
		return row, err
	}
	return row, tx.Commit(ctx)
}

func atomicMoveReservation(ctx context.Context, q *db.Queries, row db.WorkspaceHandoff, directory workspaceFileDirectory, side string) (db.WorkspaceFileOperation, error) {
	record, err := q.GetWorkspaceFileOperationByCommand(ctx, db.GetWorkspaceFileOperationByCommandParams{
		WorkspaceID: row.WorkspaceID, PhysicalKey: directory.physicalKey, CommandID: workspaceAtomicMoveCommandID(row, side),
	})
	if err == nil && (record.ActorID != row.ActorID || record.RequestHash != row.RequestHash ||
		record.DirectoryKey != directory.key || record.State != "pending") {
		err = errWorkspaceFileCommandMismatch
	}
	return record, err
}

func applyWorkspaceAtomicPublication(ctx context.Context, q *db.Queries, directories workspaceHandoffFileDirectories, source db.WorkspaceFileOperation, sides workspaceHandoffSides, receipt protocol.WorkspaceLocalHandoffResult) error {
	var resources []workspaceFileSnapshot
	if err := json.Unmarshal(source.Resources, &resources); err != nil {
		return err
	}
	if !receipt.Moved {
		resources = slices.DeleteFunc(resources, func(resource workspaceFileSnapshot) bool {
			return resource.Side != "destination"
		})
	}
	if err := relocateWorkspaceFileLocations(ctx, q, source.WorkspaceID, resources, workspaceFileRelocation{
		source:  path.Join(directories.source.root, sides.source.RelativePath),
		target:  path.Join(directories.destination.root, sides.destination.RelativePath),
		receipt: protocol.WorkspaceFileOperationResult{Operation: protocol.WorkspaceMove, Directory: receipt.Directory},
	}); err != nil {
		return err
	}
	_, err := observeWorkspaceFilesInTransaction(ctx, q, directories.destination, []workspaceFileObservation{
		{Path: sides.destination.RelativePath, Directory: receipt.Directory},
	}, true)
	return err
}
