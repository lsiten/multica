package handler

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

const workspaceHandoffMoved = "moved"

type workspaceHandoffMoveMetadata struct {
	LocalReceipt *protocol.WorkspaceLocalHandoffResult `json:"local_receipt"`
	TransferSHA  string                                `json:"transfer_sha256"`
	MoveState    string                                `json:"move_state"`
}

type workspaceHandoffMove struct {
	row      db.WorkspaceHandoff
	sides    workspaceHandoffSides
	digest   string
	mutation workspaceFileMutation
}

func workspaceHandoffMoveDigest(sides workspaceHandoffSides, metadata workspaceHandoffMoveMetadata) string {
	directory := sides.source.sourceIsDirectory()
	if sides.sameDaemon() && validWorkspaceLocalHandoffReceipt(metadata.LocalReceipt, directory, directory) {
		return metadata.LocalReceipt.SHA256
	}
	return metadata.TransferSHA
}

func workspaceHandoffTrashCommand(row db.WorkspaceHandoff, source workspaceHandoffBinding, digest string) protocol.LocalReviewCommand {
	command := source.command(row, "file_operation")
	command.CommandID = "workspace-handoff-move:" + uuidToString(row.ID)
	command.FileOperation = &protocol.WorkspaceFileOperation{Kind: protocol.WorkspaceTrash, Path: source.RelativePath,
		ExpectedFileID: source.FileID, ExpectedSHA256: digest, ExpectedDirectory: source.sourceIsDirectory()}
	return command
}

func (h *Handler) CompleteWorkspaceHandoffMove(w http.ResponseWriter, r *http.Request) {
	key, ok := workspaceHandoffRequestKey(w, r, chi.URLParam(r, "id"))
	if !ok {
		return
	}
	row, err := h.Queries.GetWorkspaceHandoff(r.Context(), key)
	if err != nil {
		writeWorkspaceHandoffResponse(w, row, err)
		return
	}
	if _, git := gitHandoffStoredSides(row); git {
		writeErrorCode(w, http.StatusConflict, "workspace_handoff_move_requires_file", "only a verified file or folder copy can be moved")
		return
	}
	// Replaying a durable receipt does not require reachable runtimes. A new
	// source mutation still passes both runtime checks before dispatch.
	sides, ok := h.reauthorizeWorkspaceHandoff(w, r, row, true)
	if !ok {
		return
	}
	actor := uuidToString(row.ActorID)
	_, source, ok := h.resolveWorkspaceHandoffSide(w, r, workspaceHandoffLookup{
		actor: actor, endpoint: sides.source.Endpoint, destination: true, allowOfflineReceipt: true,
	})
	if !ok {
		return
	}
	if source.key != sides.source.DirectoryKey {
		writeError(w, http.StatusNotFound, "workspace handoff source changed")
		return
	}
	if row.State != workspaceHandoffCopied {
		writeErrorCode(w, http.StatusConflict, "workspace_handoff_move_requires_copy", "destination publication must be confirmed before moving the source")
		return
	}
	var metadata workspaceHandoffMoveMetadata
	if json.Unmarshal(row.DestinationBinding, &metadata) != nil {
		writeWorkspaceHandoffResponse(w, row, errWorkspaceFileCommandMismatch)
		return
	}
	if metadata.MoveState == workspaceHandoffMoved {
		writeWorkspaceHandoffResponse(w, row, nil)
		return
	}
	directory := sides.source.sourceIsDirectory()
	digest := workspaceHandoffMoveDigest(sides, metadata)
	if directory && !sides.source.PrepareFolderMove {
		writeErrorCode(w, http.StatusConflict, "workspace_handoff_move_requires_file", "the folder copy was not prepared for a move")
		return
	}
	if !protocol.ValidWorkspaceFileSHA256(digest) || sides.source.FileID == "" {
		writeErrorCode(w, http.StatusConflict, "workspace_handoff_move_requires_file", "a verified workspace copy is required")
		return
	}
	command := workspaceHandoffTrashCommand(row, sides.source, digest)
	move := workspaceHandoffMove{row: row, sides: sides, digest: digest, mutation: workspaceFileMutation{directory: source, command: command}}
	ctx, stop := context.WithTimeout(context.WithoutCancel(r.Context()), workspaceHandoffSetupTTL)
	defer stop()
	h.completeWorkspaceHandoffMove(w, r.WithContext(ctx), move)
}

func (h *Handler) completeWorkspaceHandoffMove(w http.ResponseWriter, r *http.Request, move workspaceHandoffMove) {
	ctx := r.Context()
	mutation := move.mutation
	previous, err := h.Queries.GetWorkspaceFileOperationByCommand(ctx, db.GetWorkspaceFileOperationByCommandParams{
		WorkspaceID: move.row.WorkspaceID, PhysicalKey: mutation.directory.physicalKey, CommandID: mutation.command.CommandID,
	})
	if err == nil && (previous.State != "pending" || previous.DispatchStarted) {
		h.writeWorkspaceHandoffTrashReceipt(w, ctx, move, previous)
		return
	}
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		writeWorkspaceHandoffResponse(w, move.row, err)
		return
	}
	capability := move.sides.source.peerAction(protocol.DaemonCapabilityWorkspaceVerifiedMoveV1, protocol.DaemonCapabilityWorkspaceVerifiedFolderMoveV1)
	if !workspaceHandoffRuntimeReady(w, mutation.directory.runtime, capability) {
		return
	}
	_, destination, ok := h.resolveWorkspaceHandoffSide(w, r, workspaceHandoffLookup{
		actor: uuidToString(move.row.ActorID), endpoint: move.sides.destination.Endpoint, destination: true,
	})
	if !ok || !workspaceHandoffRuntimeReady(w, destination.runtime, capability) {
		return
	}
	if destination.key != move.sides.destination.DirectoryKey || !h.verifyWorkspaceHandoffMoveTarget(ctx, move) {
		writeWorkspaceHandoffMoveConflict(w, move.row, "workspace_handoff_destination_unverified")
		return
	}
	if _, err := h.Queries.GetMemberByUserAndWorkspace(ctx, db.GetMemberByUserAndWorkspaceParams{UserID: move.row.ActorID, WorkspaceID: move.row.WorkspaceID}); err != nil {
		writeError(w, http.StatusForbidden, "workspace handoff actor no longer has access")
		return
	}
	if _, ok := h.reauthorizeWorkspaceHandoff(w, r, move.row, false); !ok {
		return
	}
	current, _, ok := h.resolveWorkspaceHandoffSide(w, r, workspaceHandoffLookup{
		actor: uuidToString(move.row.ActorID), endpoint: move.sides.source.Endpoint, destination: true,
	})
	if !ok {
		return
	}
	if current.DirectoryKey != move.sides.source.DirectoryKey || current.Path != move.sides.source.Path {
		writeWorkspaceHandoffMoveConflict(w, move.row, "workspace_handoff_source_changed")
		return
	}
	h.trashWorkspaceHandoffSource(w, ctx, move)
}

func (h *Handler) verifyWorkspaceHandoffMoveTarget(ctx context.Context, move workspaceHandoffMove) bool {
	action := move.sides.source.peerAction(protocol.WorkspaceTransferReceiveVerify, protocol.WorkspaceFolderHandoffReceiveVerify)
	command := move.sides.destination.command(move.row, action)
	command.WorkspaceTransferReceive = &protocol.WorkspaceTransferReceiveCommand{SHA256: move.digest}
	verify, stop := context.WithTimeout(ctx, workspaceHandoffControlTTL)
	defer stop()
	result, err := h.runWorkspaceHandoffCommand(verify, command)
	receipt := result.WorkspaceTransferReceive
	return err == nil && result.Error == "" && receipt != nil && receipt.State == protocol.WorkspaceTransferReceivePublished && receipt.SHA256 == move.digest
}

func writeWorkspaceHandoffMoveConflict(w http.ResponseWriter, row db.WorkspaceHandoff, code string) {
	writeJSON(w, http.StatusConflict, workspaceHandoffResponse{ID: uuidToString(row.ID), State: workspaceHandoffCopied, Error: code})
}
