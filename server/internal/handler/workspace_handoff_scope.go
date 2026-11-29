package handler

import (
	"encoding/json"
	"net/http"
	"strings"

	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

type workspaceHandoffEndpoint struct {
	RuntimeID         string `json:"runtime_id"`
	TaskID            string `json:"task_id,omitempty"`
	ProjectResourceID string `json:"project_resource_id,omitempty"`
	Path              string `json:"path,omitempty"`
}

type workspaceHandoffSource struct {
	workspaceHandoffEndpoint
	FileID     string `json:"file_id"`
	SnapshotID string `json:"snapshot_id,omitempty"`
}

type workspaceHandoffDestination struct {
	workspaceHandoffEndpoint
	RelativePath string `json:"relative_path"`
}

type workspaceHandoffStart struct {
	ID                string                      `json:"id"`
	Source            workspaceHandoffSource      `json:"source"`
	Destination       workspaceHandoffDestination `json:"destination"`
	PrepareFolderMove bool                        `json:"prepare_folder_move,omitempty"`
}

// This binding is written by the server. The original endpoint is retained
// for fresh authorization before a stored receipt is exposed or canceled.
type workspaceHandoffBinding struct {
	Kind              string                         `json:"kind,omitempty"`
	Git               *workspaceGitHandoffRepository `json:"git,omitempty"`
	Endpoint          workspaceHandoffEndpoint       `json:"endpoint"`
	TaskID            string                         `json:"task_id,omitempty"`
	ResourceID        string                         `json:"resource_id,omitempty"`
	Path              string                         `json:"path"`
	DirectoryRoot     string                         `json:"directory_root,omitempty"`
	DirectoryKey      string                         `json:"directory_key"`
	DaemonID          string                         `json:"daemon_id"`
	RelativePath      string                         `json:"relative_path"`
	FileID            string                         `json:"file_id,omitempty"`
	SnapshotID        string                         `json:"snapshot_id,omitempty"`
	SourceDirectory   *bool                          `json:"source_directory,omitempty"`
	PrepareFolderMove bool                           `json:"prepare_folder_move,omitempty"`
	TransferSHA256    string                         `json:"transfer_sha256,omitempty"`
	AtomicMoveClaim   string                         `json:"atomic_move_claim,omitempty"`
	gitClaimAffinity  bool
	fileClaimAffinity bool
}

type workspaceHandoffSides struct {
	source, destination   workspaceHandoffBinding
	destinationOffline    bool
	destinationCanReclaim bool
	sourcePhysicalKey     string
	sourceMoveProof       bool
}

func (b workspaceHandoffBinding) sourceIsDirectory() bool {
	return b.SourceDirectory != nil && *b.SourceDirectory
}

func (b workspaceHandoffBinding) peerAction(file, folder string) string {
	if b.sourceIsDirectory() {
		return folder
	}
	return file
}

func (b workspaceHandoffBinding) command(row db.WorkspaceHandoff, action string) protocol.LocalReviewCommand {
	return protocol.LocalReviewCommand{
		WorkspaceID: uuidToString(row.WorkspaceID), ActorID: uuidToString(row.ActorID),
		RuntimeID: b.Endpoint.RuntimeID, TaskID: b.TaskID, ProjectResourceID: b.ResourceID,
		Path: b.Path, DirectoryRoot: b.DirectoryRoot, RelativePath: b.RelativePath,
		FileID: b.FileID, SnapshotID: b.SnapshotID, Action: action,
	}
}

func validWorkspaceHandoffEndpoint(side workspaceHandoffEndpoint) bool {
	if (side.TaskID == "") == (side.ProjectResourceID == "") || len(side.Path) > 4096 || strings.ContainsRune(side.Path, 0) {
		return false
	}
	for _, part := range strings.Split(strings.ReplaceAll(side.Path, "\\", "/"), "/") {
		if part == "." || part == ".." {
			return false
		}
	}
	return true
}

type workspaceHandoffLookup struct {
	actor                            string
	endpoint                         workspaceHandoffEndpoint
	destination, allowOfflineReceipt bool
}

func (h *Handler) resolveWorkspaceHandoffSide(w http.ResponseWriter, r *http.Request, lookup workspaceHandoffLookup) (workspaceHandoffBinding, workspaceFileDirectory, bool) {
	ctx := r.Context()
	endpoint := lookup.endpoint
	runtimeID, ok := parseUUIDOrBadRequest(w, endpoint.RuntimeID, "runtime_id")
	if !ok {
		return workspaceHandoffBinding{}, workspaceFileDirectory{}, false
	}
	endpoint.RuntimeID = uuidToString(runtimeID)
	workspaceID := parseUUID(ctxWorkspaceID(ctx))
	selected := endpoint.Path
	if selected == "" && endpoint.ProjectResourceID != "" {
		id, ok := parseUUIDOrBadRequest(w, endpoint.ProjectResourceID, "project_resource_id")
		if !ok {
			return workspaceHandoffBinding{}, workspaceFileDirectory{}, false
		}
		row, err := h.Queries.GetProjectResourceInWorkspace(ctx, db.GetProjectResourceInWorkspaceParams{ID: id, WorkspaceID: workspaceID})
		var ref localDirectoryRef
		if err != nil || row.ResourceType != "local_directory" || json.Unmarshal(row.ResourceRef, &ref) != nil {
			writeError(w, http.StatusNotFound, "project directory not found")
			return workspaceHandoffBinding{}, workspaceFileDirectory{}, false
		}
		selected = ref.LocalPath
	}
	input := localReviewDirectoryInput{userID: lookup.actor, runtimeID: endpoint.RuntimeID, taskID: endpoint.TaskID,
		projectResourceID: endpoint.ProjectResourceID, path: selected, allowOfflineReceipt: lookup.allowOfflineReceipt}
	if lookup.destination {
		input.action = "file_operation"
	}
	directory, ok := h.authorizeLocalReviewDirectory(w, r, input)
	if !ok {
		return workspaceHandoffBinding{}, workspaceFileDirectory{}, false
	}
	runtime, err := h.Queries.GetAgentRuntimeForWorkspace(ctx, db.GetAgentRuntimeForWorkspaceParams{ID: runtimeID, WorkspaceID: workspaceID})
	if err != nil || directory.binding.RuntimeID != endpoint.RuntimeID || (directory.directoryRoot != "" && runtime.DaemonID.String != directory.daemonID) {
		writeError(w, http.StatusNotFound, "workspace handoff runtime not found")
		return workspaceHandoffBinding{}, workspaceFileDirectory{}, false
	}
	if lookup.destination && uuidToString(runtime.OwnerID) != lookup.actor {
		writeError(w, http.StatusForbidden, "only the destination runtime owner can copy files into it")
		return workspaceHandoffBinding{}, workspaceFileDirectory{}, false
	}
	files := newWorkspaceFileDirectory(runtime, directory.binding)
	return workspaceHandoffBinding{
		Endpoint: endpoint, Path: directory.binding.WorkDir, DirectoryRoot: directory.directoryRoot,
		TaskID: directory.binding.TaskID, ResourceID: directory.binding.ProjectResourceID,
		DirectoryKey: files.key, DaemonID: runtime.DaemonID.String,
		fileClaimAffinity: runtimeHasCapability(runtime.Metadata, protocol.DaemonCapabilityWorkspaceTransferHandoffAffinityV1),
	}, files, true
}

func (h *Handler) reauthorizeWorkspaceHandoff(w http.ResponseWriter, r *http.Request, row db.WorkspaceHandoff, allowOfflineReceipt bool) (workspaceHandoffSides, bool) {
	var sides workspaceHandoffSides
	if json.Unmarshal(row.SourceBinding, &sides.source) != nil || json.Unmarshal(row.DestinationBinding, &sides.destination) != nil {
		writeError(w, http.StatusInternalServerError, "workspace handoff scope unavailable")
		return workspaceHandoffSides{}, false
	}
	if sides.source.Kind != "" || sides.destination.Kind != "" || sides.source.Git != nil || sides.destination.Git != nil {
		writeError(w, http.StatusNotFound, workspaceHandoffNotFound)
		return workspaceHandoffSides{}, false
	}
	actor := uuidToString(row.ActorID)
	for _, lookup := range []struct {
		old         workspaceHandoffBinding
		destination bool
	}{{sides.source, false}, {sides.destination, true}} {
		failure := &rpcResponseCapture{}
		resolved, files, ok := h.resolveWorkspaceHandoffSide(failure, r, workspaceHandoffLookup{
			actor: actor, endpoint: lookup.old.Endpoint, destination: lookup.destination, allowOfflineReceipt: allowOfflineReceipt,
		})
		if !ok {
			writeWorkspaceHandoffScopeError(w, failure, workspaceHandoffNotFound)
			return workspaceHandoffSides{}, false
		}
		if resolved.DirectoryKey != lookup.old.DirectoryKey || resolved.Path != lookup.old.Path || resolved.DirectoryRoot != lookup.old.DirectoryRoot || resolved.DaemonID != lookup.old.DaemonID {
			writeError(w, http.StatusNotFound, "workspace handoff directory changed")
			return workspaceHandoffSides{}, false
		}
		if sides.sameDaemon() && uuidToString(files.runtime.OwnerID) != actor {
			writeError(w, http.StatusForbidden, "only the source and destination runtime owner can copy files locally")
			return workspaceHandoffSides{}, false
		}
		if lookup.destination {
			sides.destinationOffline = files.runtime.Status == "offline"
			sides.destinationCanReclaim = runtimeHasCapability(files.runtime.Metadata, protocol.DaemonCapabilityWorkspaceTransferRestartReclaimV1)
		} else {
			sides.sourcePhysicalKey = files.physicalKey
			sides.sourceMoveProof = files.runtime.Status == "online" && runtimeHasCapability(files.runtime.Metadata, protocol.DaemonCapabilityWorkspaceLocalMoveProofV1)
		}
	}
	return sides, true
}
