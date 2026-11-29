package handler

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

const workspaceHandoffLocalUnknownCode = "workspace_handoff_publication_unconfirmed"

func (sides workspaceHandoffSides) sameDaemon() bool {
	return sides.source.DaemonID != "" && sides.source.DaemonID == sides.destination.DaemonID
}

func workspaceHandoffLocalReady(w http.ResponseWriter, actor string, source, destination db.AgentRuntime) bool {
	if uuidToString(source.OwnerID) != actor || uuidToString(destination.OwnerID) != actor {
		writeError(w, http.StatusForbidden, "only the source and destination runtime owner can copy files locally")
		return false
	}
	if !runtimeHasCapability(source.Metadata, protocol.DaemonCapabilityWorkspaceLocalHandoffV1) {
		writeErrorCode(w, http.StatusConflict, "workspace_handoff_same_host", "daemon does not support local workspace copy")
		return false
	}
	return workspaceHandoffRuntimeReady(w, source, protocol.DaemonCapabilityWorkspaceLocalHandoffV1) &&
		workspaceHandoffRuntimeReady(w, destination, protocol.DaemonCapabilityWorkspaceLocalHandoffV1)
}

type workspaceHandoffFileDirectories struct {
	source, destination workspaceFileDirectory
}

func (h *Handler) captureWorkspaceHandoffLocalSource(ctx context.Context, directories workspaceHandoffFileDirectories, sourceID string) (db.WorkspaceFileResource, error) {
	if directories.source.hostKey != directories.destination.hostKey {
		return db.WorkspaceFileResource{}, errWorkspaceFileUnavailable
	}
	tx, err := h.TxStarter.Begin(ctx)
	if err != nil {
		return db.WorkspaceFileResource{}, err
	}
	defer tx.Rollback(ctx)
	q := h.Queries.WithTx(tx)
	host, err := lockWorkspaceFileHost(ctx, q, directories.source)
	if err != nil {
		return db.WorkspaceFileResource{}, err
	}
	for _, directory := range []workspaceFileDirectory{directories.source, directories.destination} {
		if err := checkWorkspaceFileRead(ctx, q, directory, host.Revision); err != nil {
			return db.WorkspaceFileResource{}, err
		}
	}
	file, err := q.GetWorkspaceFileResource(ctx, db.GetWorkspaceFileResourceParams{
		WorkspaceID: directories.source.workspaceID, DirectoryKey: directories.source.key, ID: parseUUID(sourceID),
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return db.WorkspaceFileResource{}, errWorkspaceFileUnavailable
	}
	if err != nil {
		return db.WorkspaceFileResource{}, err
	}
	if file.State != "active" || !protocol.ValidWorkspaceOperationPath(file.RelativePath) {
		return db.WorkspaceFileResource{}, errWorkspaceFileUnavailable
	}
	return file, tx.Commit(ctx)
}

func (h *Handler) startWorkspaceLocalHandoff(w http.ResponseWriter, r *http.Request, admission workspaceHandoffAdmission) {
	ctx := r.Context()
	if admission.localMove != nil {
		admission.atomicMoveToken = randomID()
		admission.sides.source.AtomicMoveClaim = workspaceFileDigest(admission.atomicMoveToken)
	}
	row, admitted, err := h.admitWorkspaceHandoff(ctx, admission)
	if !admitted {
		if errors.Is(err, errWorkspaceFileDirectoryBusy) || errors.Is(err, errWorkspaceFileUnavailable) {
			writeWorkspaceFileCoordinationError(w, err)
			return
		}
		h.respondWorkspaceHandoffReplay(w, r, row, admission.hash, err)
		return
	}
	setup, stop := context.WithDeadline(context.WithoutCancel(ctx), row.ExpiresAt.Time)
	defer stop()
	outcome, receipt := h.dispatchWorkspaceLocalHandoff(setup, r, row, admission)
	settle, release := context.WithTimeout(context.WithoutCancel(ctx), workspaceHandoffControlTTL)
	defer release()
	if admission.localMove != nil {
		row, err = h.settleWorkspaceAtomicMove(settle, workspaceAtomicMoveSettlement{row: row, admission: admission, outcome: outcome, receipt: receipt})
	} else if receipt == nil {
		row, err = h.settleWorkspaceHandoff(settle, row, outcome)
	} else {
		row, err = h.recordWorkspaceLocalHandoff(settle, row, receipt)
	}
	writeWorkspaceHandoffResponse(w, row, err)
}

func (h *Handler) dispatchWorkspaceLocalHandoff(ctx context.Context, request *http.Request, row db.WorkspaceHandoff, admission workspaceHandoffAdmission) (workspaceHandoffOutcome, *protocol.WorkspaceLocalHandoffResult) {
	sides := admission.sides
	if _, err := h.Queries.GetMemberByUserAndWorkspace(ctx, db.GetMemberByUserAndWorkspaceParams{UserID: row.ActorID, WorkspaceID: row.WorkspaceID}); err != nil {
		return workspaceHandoffOutcome{state: workspaceHandoffFailed, code: "workspace_handoff_local_access_changed"}, nil
	}
	if _, ok := h.reauthorizeWorkspaceHandoff(&rpcResponseCapture{}, request.WithContext(ctx), row, false); !ok {
		return workspaceHandoffOutcome{state: workspaceHandoffFailed, code: "workspace_handoff_local_access_changed"}, nil
	}
	source := workspaceLocalHandoffCommand(row, sides, protocol.WorkspaceLocalHandoffCopy, admission.localMove != nil)
	if admission.localMove != nil {
		source.ID = workspaceAtomicMoveRelayID(row)
		source.ClaimToken = admission.atomicMoveToken
	}
	if ctx.Err() != nil {
		return workspaceHandoffOutcome{state: workspaceHandoffFailed, code: "workspace_handoff_local_dispatch_failed"}, nil
	}
	exchange, err := h.enqueueLocalReview(ctx, source)
	if err != nil {
		if admission.localMove != nil && !errors.Is(err, errWorkspaceFileSignalUnclaimed) &&
			!errors.Is(err, errLocalReviewRelayBusy) && !errors.Is(err, errLocalReviewSignalSize) {
			return workspaceHandoffOutcome{state: workspaceHandoffUnknown, code: workspaceHandoffLocalUnknownCode}, nil
		}
		return workspaceHandoffOutcome{state: workspaceHandoffFailed, code: "workspace_handoff_local_dispatch_failed"}, nil
	}
	result, err := h.localReviewRelay.wait(ctx, exchange)
	if err != nil {
		return workspaceHandoffOutcome{state: workspaceHandoffUnknown, code: workspaceHandoffLocalUnknownCode}, nil
	}
	return classifyWorkspaceLocalHandoffResult(result, sides.source, admission.localMove != nil)
}

func workspaceLocalHandoffCommand(row db.WorkspaceHandoff, sides workspaceHandoffSides, action string, atomicMove bool) protocol.LocalReviewCommand {
	source := sides.source.command(row, action)
	source.CommandID = uuidToString(row.ID)
	target := sides.destination.command(row, action)
	source.WorkspaceLocalHandoff = &protocol.WorkspaceLocalHandoffCommand{
		SourceDirectory:   sides.source.SourceDirectory,
		VerifyFolder:      sides.source.PrepareFolderMove,
		AttemptAtomicMove: atomicMove,
		Destination: protocol.WorkspaceLocalHandoffDestination{
			RuntimeID: target.RuntimeID, TaskID: target.TaskID, ProjectResourceID: target.ProjectResourceID,
			Path: target.Path, DirectoryRoot: target.DirectoryRoot, RelativePath: target.RelativePath,
		},
	}
	return source
}

func classifyWorkspaceLocalHandoffResult(result protocol.LocalReviewResult, source workspaceHandoffBinding, atomicMove bool) (workspaceHandoffOutcome, *protocol.WorkspaceLocalHandoffResult) {
	if !result.EffectsUnknown {
		if result.FileOperationRejected && result.Error != "" && result.WorkspaceLocalHandoff == nil {
			code := "workspace_handoff_local_rejected"
			if result.Error == protocol.WorkspaceLocalHandoffDestinationConflict {
				code = workspaceHandoffNameOccupied
			}
			return workspaceHandoffOutcome{state: workspaceHandoffFailed, code: code}, nil
		}
		if result.Error == "" && !result.FileOperationRejected && source.SourceDirectory != nil {
			receipt := result.WorkspaceLocalHandoff
			directory := *source.SourceDirectory
			if validWorkspaceLocalHandoffReceipt(receipt, directory, source.PrepareFolderMove) ||
				(atomicMove && receipt != nil && receipt.Moved && receipt.Directory == directory && receipt.Bytes >= 0 && receipt.SHA256 == "") {
				return workspaceHandoffOutcome{state: workspaceHandoffCopied}, receipt
			}
		}
	}
	return workspaceHandoffOutcome{state: workspaceHandoffUnknown, code: workspaceHandoffLocalUnknownCode}, nil
}

func validWorkspaceLocalHandoffReceipt(receipt *protocol.WorkspaceLocalHandoffResult, directory, verifyFolder bool) bool {
	if receipt == nil || receipt.Moved || receipt.Bytes < 0 || receipt.Directory != directory {
		return false
	}
	if directory && !verifyFolder {
		return receipt.SHA256 == ""
	}
	digest, err := hex.DecodeString(receipt.SHA256)
	return err == nil && len(digest) == sha256.Size && hex.EncodeToString(digest) == receipt.SHA256
}

func (h *Handler) recordWorkspaceLocalHandoff(ctx context.Context, row db.WorkspaceHandoff, receipt *protocol.WorkspaceLocalHandoffResult) (db.WorkspaceHandoff, error) {
	return recordWorkspaceLocalHandoffReceipt(ctx, h.Queries, row, receipt)
}

func recordWorkspaceLocalHandoffReceipt(ctx context.Context, q *db.Queries, row db.WorkspaceHandoff, receipt *protocol.WorkspaceLocalHandoffResult) (db.WorkspaceHandoff, error) {
	data, err := json.Marshal(receipt)
	if err != nil {
		return db.WorkspaceHandoff{}, err
	}
	settled, err := q.SettleWorkspaceLocalHandoff(ctx, db.SettleWorkspaceLocalHandoffParams{
		WorkspaceID: row.WorkspaceID, ActorID: row.ActorID, ID: row.ID, Receipt: data, UnconfirmedCode: workspaceHandoffLocalUnknownCode,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return q.GetWorkspaceHandoff(ctx, db.GetWorkspaceHandoffParams{WorkspaceID: row.WorkspaceID, ActorID: row.ActorID, ID: row.ID})
	}
	return settled, err
}

func (h *Handler) syncWorkspaceLocalHandoff(ctx context.Context, row db.WorkspaceHandoff) (db.WorkspaceHandoff, error) {
	// A local operation has no peer session to cancel or poll. If the server
	// has yet to receive the admitted command's result, the target may already
	// exist. The original dispatch can still settle a confirmed receipt.
	if row.State == workspaceHandoffStarting && !row.ExpiresAt.Time.After(time.Now()) {
		return h.settleWorkspaceHandoff(ctx, row, workspaceHandoffOutcome{state: workspaceHandoffUnknown, code: workspaceHandoffLocalUnknownCode})
	}
	return row, nil
}
