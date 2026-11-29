package handler

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"time"

	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

const workspaceFileReceiptTimeout = 10 * time.Second

func (h *Handler) relayWorkspaceFileCommand(ctx context.Context, command protocol.LocalReviewCommand) (protocol.LocalReviewResult, error) {
	exchange, err := h.enqueueLocalReview(ctx, command)
	if err != nil {
		return protocol.LocalReviewResult{}, err
	}
	return h.localReviewRelay.wait(ctx, exchange)
}

func (h *Handler) markWorkspaceFileDispatch(ctx context.Context, mutation workspaceFileMutation) (db.WorkspaceFileOperation, error) {
	tx, err := h.TxStarter.Begin(ctx)
	if err != nil {
		return db.WorkspaceFileOperation{}, err
	}
	defer tx.Rollback(ctx)
	q := h.Queries.WithTx(tx)
	if _, err := lockWorkspaceFileHost(ctx, q, mutation.directory); err != nil {
		return db.WorkspaceFileOperation{}, err
	}
	record, err := q.GetWorkspaceFileOperation(ctx, db.GetWorkspaceFileOperationParams{WorkspaceID: mutation.directory.workspaceID, ID: mutation.admission.ID})
	if err != nil {
		return record, err
	}
	if record.State == "pending" {
		if record.DispatchStarted && (mutation.command.ProjectResourceID != "" ||
			(h.localReviewRelay.signals != nil && sharedReviewMetadata(mutation.command) == sharedFileOperation) ||
			(mutation.command.FileOperation != nil && mutation.command.FileOperation.ExpectedSHA256 != "")) {
			return record, errWorkspaceFileOperationUnknown
		}
		record, err = q.MarkWorkspaceFileOperationDispatched(ctx, db.MarkWorkspaceFileOperationDispatchedParams{WorkspaceID: mutation.directory.workspaceID, ID: mutation.admission.ID})
		if err != nil {
			return record, err
		}
	}
	return record, tx.Commit(ctx)
}

func writeWorkspaceFileOperationResult(w http.ResponseWriter, result protocol.LocalReviewResult) {
	if result.Error != "" {
		if result.FileOperationRejected && !result.EffectsUnknown {
			body := map[string]string{"code": "workspace_file_operation_rejected", "error": result.Error}
			if result.FileOperationDestinationExists {
				body["reason"] = "destination_exists"
			}
			writeJSON(w, http.StatusConflict, body)
		} else {
			writeError(w, http.StatusConflict, result.Error)
		}
		return
	}
	result.ClaimToken = ""
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, result)
}

func (h *Handler) forwardWorkspaceFileOperation(w http.ResponseWriter, r *http.Request, mutation workspaceFileMutation) {
	record, err := h.admitWorkspaceFileMutation(r.Context(), mutation)
	if err != nil {
		writeWorkspaceFileCoordinationError(w, err)
		return
	}
	mutation.admission = record
	mutation.command.FileOperationID = uuidToString(record.ID)
	if mutation.command.Action == "edit" || mutation.command.Action == "merge_edit" {
		var intent workspaceFileEditIntent
		if json.Unmarshal(record.Operation, &intent) != nil || intent.FileID != mutation.command.FileID || intent.Kind != mutation.command.Action {
			writeWorkspaceFileCoordinationError(w, errWorkspaceFileCommandMismatch)
			return
		}
		mutation.command.RelativePath = intent.Path
	}
	if record.State != "pending" {
		result, err := completedWorkspaceFileResult(record)
		if err != nil {
			writeWorkspaceFileCoordinationError(w, err)
			return
		}
		writeWorkspaceFileOperationResult(w, result)
		return
	}
	// Admitted project writes perform these checks in the owning runtime immediately
	// before applying the operation. Older runtimes still require the identity probe.
	direct := mutation.command.ProjectResourceID != "" && mutation.command.Action == "file_operation" &&
		runtimeHasCapability(mutation.directory.runtime.Metadata, protocol.DaemonCapabilityProjectWorkspaceFileAdmittedWritesV1)
	if !direct && !h.probeWorkspaceFileMutation(r.Context(), mutation.command) {
		mutation.requiresUnsent = true
		result, err := h.completeWorkspaceFileMutation(r.Context(), mutation, protocol.LocalReviewResult{Error: "runtime cannot confirm file operation identities", FileOperationRejected: true})
		if err != nil {
			writeWorkspaceFileCoordinationError(w, err)
			return
		}
		writeWorkspaceFileOperationResult(w, result)
		return
	}
	record, err = h.markWorkspaceFileDispatch(r.Context(), mutation)
	if err != nil {
		writeWorkspaceFileCoordinationError(w, err)
		return
	}
	if record.State != "pending" {
		result, err := completedWorkspaceFileResult(record)
		if err != nil {
			writeWorkspaceFileCoordinationError(w, err)
			return
		}
		writeWorkspaceFileOperationResult(w, result)
		return
	}
	// Once dispatch is recorded, the runtime may apply the mutation even if the HTTP caller leaves.
	base := context.WithoutCancel(r.Context())
	execution, stop := context.WithTimeout(base, localReviewSignalTTL)
	defer stop()
	result, err := h.executeAdmittedWorkspaceFileMutation(execution, mutation)
	if err != nil {
		if result.Error != "" {
			writeError(w, http.StatusConflict, result.Error)
		} else {
			writeWorkspaceFileCoordinationError(w, err)
		}
		return
	}
	writeWorkspaceFileOperationResult(w, result)
}

func (h *Handler) probeWorkspaceFileMutation(ctx context.Context, command protocol.LocalReviewCommand) bool {
	probe := sharedWorkspaceFileCommand(command)
	probe.Action, probe.CommandID, probe.FileOperationID, probe.FileOperation = "workspace_files", "", "", nil
	probe.RelativePath, probe.Offset, probe.Limit = ".", 0, 1
	recursive := false
	probe.Recursive = &recursive
	capability, err := h.relayWorkspaceFileCommand(ctx, probe)
	var supported struct {
		Path          string `json:"path"`
		Supported     bool   `json:"file_operation_identity_supported"`
		EditSupported bool   `json:"file_edit_identity_supported"`
	}
	if err != nil || capability.Error != "" || json.Unmarshal(capability.Page, &supported) != nil || supported.Path != command.Path {
		return false
	}
	if command.Action == "file_operation" {
		return supported.Supported
	}
	return supported.EditSupported
}

func (h *Handler) executeAdmittedWorkspaceFileMutation(ctx context.Context, mutation workspaceFileMutation) (protocol.LocalReviewResult, error) {
	physical, err := h.relayWorkspaceFileCommand(ctx, mutation.command)
	if errors.Is(err, errWorkspaceFileSignalUnclaimed) {
		physical = protocol.LocalReviewResult{
			Error: "file operation expired before the runtime received it", FileOperationRejected: true,
		}
		err = nil
	}
	if err != nil {
		return physical, err
	}
	settlement, finish := context.WithTimeout(context.WithoutCancel(ctx), workspaceFileReceiptTimeout)
	defer finish()
	result, err := h.completeWorkspaceFileMutation(settlement, mutation, physical)
	if err != nil {
		return physical, err
	}
	return result, nil
}
