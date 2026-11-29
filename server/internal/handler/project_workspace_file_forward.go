package handler

import (
	"context"
	"net/http"

	"github.com/multica-ai/multica/server/pkg/protocol"
)

type projectWorkspaceFileRequest struct {
	command   protocol.LocalReviewCommand
	source    localReviewDirectory
	directory workspaceFileDirectory
}

func (h *Handler) checkProjectWorkspaceFileRequest(ctx context.Context, w http.ResponseWriter, request projectWorkspaceFileRequest) (allowed, handled bool) {
	command := request.command
	if command.Action == "file_operation" {
		handled, err := h.serveWorkspaceFileOperationStatus(ctx, w, workspaceFileOperationReplay{
			workspaceID: command.WorkspaceID, actorID: command.ActorID, commandID: command.CommandID,
			operation: command.FileOperation, projectDirectoryKey: request.directory.key,
		})
		if err != nil {
			writeWorkspaceFileCoordinationError(w, err)
			return false, true
		}
		if handled {
			return false, true
		}
		if request.directory.runtime.Status == "offline" {
			writeError(w, http.StatusConflict, "directory runtime is offline")
			return false, true
		}
	}
	allowed = request.operationsAuthorized()
	if protocol.IsProjectWorkspaceFileOperation(command.Action) && !allowed {
		writeErrorCode(w, http.StatusConflict, "workspace_file_operations_upgrade_required", "registered project file operations require the owning managed runtime")
		return false, true
	}
	return allowed, false
}

func (r projectWorkspaceFileRequest) operationsAuthorized() bool {
	runtime, source, command := r.directory.runtime, r.source, r.command
	return (command.Scope == "" || command.Scope == "directory") &&
		source.directoryRoot != "" && source.directoryRoot == r.directory.binding.WorkDir &&
		source.daemonID != "" && runtime.DaemonID.Valid && runtime.DaemonID.String == source.daemonID &&
		runtime.RuntimeMode == "local" && runtime.Status == "online" && uuidToString(runtime.OwnerID) == command.ActorID &&
		runtimeHasCapability(runtime.Metadata, protocol.DaemonCapabilityProjectWorkspaceFileOperationsV1)
}
