package handler

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"path"
	"strings"
	"time"

	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

type workspaceItemRequest struct {
	RuntimeID         string `json:"runtime_id"`
	TaskID            string `json:"task_id,omitempty"`
	ProjectResourceID string `json:"project_resource_id,omitempty"`
	Path              string `json:"path,omitempty"`
	RelativePath      string `json:"relative_path"`
}

func (h *Handler) ResolveWorkspaceItem(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	actor, ok := requireUserID(w, r)
	if !ok {
		return
	}
	if isMachineCredentialActor(r) {
		writeError(w, http.StatusForbidden, "human actor required")
		return
	}
	if ctxWorkspaceID(r.Context()) == "" {
		writeError(w, http.StatusBadRequest, "workspace required")
		return
	}
	input, ok := readWorkspaceItemRequest(w, r)
	if !ok {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 12*time.Second)
	defer cancel()
	r = r.WithContext(ctx)
	command, directory, ok := h.authorizeWorkspaceItem(w, r, actor, input)
	if !ok {
		return
	}
	directory, err := h.captureWorkspaceFileRead(ctx, directory)
	if err != nil {
		writeWorkspaceItemError(w, err)
		return
	}
	exchange, err := h.enqueueLocalReview(ctx, command)
	if err != nil {
		writeError(w, http.StatusTooManyRequests, "workspace item relay busy")
		return
	}
	result, err := h.localReviewRelay.wait(ctx, exchange)
	if err != nil {
		writeError(w, http.StatusGatewayTimeout, "workspace item runtime did not respond")
		return
	}
	if result.Error != "" {
		writeWorkspaceItemError(w, errWorkspaceFileUnavailable)
		return
	}
	item := result.WorkspaceItem
	snapshot := bytes.TrimSpace(result.Snapshot)
	if !validWorkspaceItemMetadata(item, command.RelativePath) || len(result.Page) != 0 || len(result.Edit) != 0 ||
		len(result.Review) != 0 || len(snapshot) != 0 && !bytes.Equal(snapshot, []byte("null")) ||
		result.EffectsUnknown || result.FileOperationRejected {
		writeError(w, http.StatusBadGateway, "invalid workspace item response")
		return
	}
	if _, err := h.Queries.GetMemberByUserAndWorkspace(ctx, db.GetMemberByUserAndWorkspaceParams{UserID: parseUUID(actor), WorkspaceID: directory.workspaceID}); err != nil {
		writeError(w, http.StatusForbidden, "workspace membership required")
		return
	}
	current, currentDirectory, ok := h.authorizeWorkspaceItem(w, r, actor, input)
	if !ok {
		return
	}
	if currentDirectory.key != directory.key || current.Path != command.Path || current.DirectoryRoot != command.DirectoryRoot {
		writeWorkspaceItemError(w, errWorkspaceFileUnavailable)
		return
	}
	resolved, err := h.observeWorkspaceItem(ctx, directory, *item)
	if err != nil {
		writeWorkspaceItemError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, resolved)
}

func readWorkspaceItemRequest(w http.ResponseWriter, r *http.Request) (workspaceItemRequest, bool) {
	var input workspaceItemRequest
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10))
	decoder.DisallowUnknownFields()
	root := func(value string) bool {
		normalized := strings.ReplaceAll(value, "\\", "/")
		absolute := path.IsAbs(normalized) || len(normalized) >= 3 && normalized[1:3] == ":/"
		return value == "" || (absolute && len(value) <= 4096 && !strings.ContainsRune(value, 0) && path.Clean(normalized) == normalized)
	}
	if err := decoder.Decode(&input); err != nil || !errors.Is(decoder.Decode(&struct{}{}), io.EOF) ||
		(input.TaskID == "") == (input.ProjectResourceID == "") || !root(input.Path) || !protocol.ValidWorkspaceOperationPath(input.RelativePath) {
		writeError(w, http.StatusBadRequest, "invalid workspace item request")
		return workspaceItemRequest{}, false
	}
	runtimeID, ok := parseUUIDOrBadRequest(w, input.RuntimeID, "runtime_id")
	if !ok {
		return workspaceItemRequest{}, false
	}
	input.RuntimeID = uuidToString(runtimeID)
	if input.TaskID != "" {
		taskID, ok := parseUUIDOrBadRequest(w, input.TaskID, "task_id")
		if !ok {
			return workspaceItemRequest{}, false
		}
		input.TaskID = uuidToString(taskID)
	} else {
		resourceID, ok := parseUUIDOrBadRequest(w, input.ProjectResourceID, "project_resource_id")
		if !ok {
			return workspaceItemRequest{}, false
		}
		input.ProjectResourceID = uuidToString(resourceID)
	}
	return input, true
}

func (h *Handler) authorizeWorkspaceItem(w http.ResponseWriter, r *http.Request, actor string, input workspaceItemRequest) (protocol.LocalReviewCommand, workspaceFileDirectory, bool) {
	var command protocol.LocalReviewCommand
	var directory workspaceFileDirectory
	scope := "run"
	if input.ProjectResourceID != "" {
		scope = "directory"
		if input.Path == "" {
			path, ok := h.workspaceReviewPeerRegisteredRoot(w, r, input.ProjectResourceID)
			if !ok {
				return command, directory, false
			}
			input.Path = path
		}
	}
	source, ok := h.authorizeLocalReviewDirectory(w, r, localReviewDirectoryInput{
		userID: actor, taskID: input.TaskID, projectResourceID: input.ProjectResourceID,
		runtimeID: input.RuntimeID, path: input.Path, scope: scope, action: protocol.WorkspaceItemAction,
	})
	if !ok {
		return command, directory, false
	}
	workspace := ctxWorkspaceID(r.Context())
	runtime, err := h.Queries.GetAgentRuntimeForWorkspace(r.Context(), db.GetAgentRuntimeForWorkspaceParams{
		ID: parseUUID(input.RuntimeID), WorkspaceID: parseUUID(workspace),
	})
	if err != nil || source.binding.RuntimeID != input.RuntimeID ||
		(source.directoryRoot != "" && runtime.DaemonID.String != source.daemonID) {
		writeError(w, http.StatusNotFound, "workspace item runtime not found")
		return command, directory, false
	}
	if runtime.Status != "online" || !runtime.DaemonID.Valid || runtime.DaemonID.String == "" {
		writeErrorCode(w, http.StatusConflict, "workspace_item_runtime_offline", "workspace item runtime is offline")
		return command, directory, false
	}
	if !runtimeHasCapability(runtime.Metadata, protocol.DaemonCapabilityWorkspaceItemV1) {
		writeErrorCode(w, http.StatusNotImplemented, "workspace_item_unsupported", "runtime does not support workspace item metadata")
		return command, directory, false
	}
	source.binding.RelativePath = input.RelativePath
	command = protocol.LocalReviewCommand{
		WorkspaceID: workspace, RuntimeID: input.RuntimeID, ActorID: actor, TaskID: source.binding.TaskID,
		ProjectResourceID: source.binding.ProjectResourceID, Path: source.binding.WorkDir, DirectoryRoot: source.directoryRoot,
		RelativePath: input.RelativePath, Scope: scope, Action: protocol.WorkspaceItemAction,
	}
	return command, newWorkspaceFileDirectory(runtime, source.binding), true
}

func validWorkspaceItemMetadata(item *protocol.WorkspaceItemMetadata, expectedPath string) bool {
	return item != nil && item.Path == expectedPath && item.Directory != nil &&
		(item.Size == nil || (!*item.Directory && *item.Size >= 0)) &&
		(item.ContentRevision == "" || (!*item.Directory && protocol.ValidWorkspaceContentRevision(item.ContentRevision)))
}

func writeWorkspaceItemError(w http.ResponseWriter, err error) {
	if errors.Is(err, errWorkspaceFileUnavailable) {
		writeErrorCode(w, http.StatusConflict, "workspace_item_unavailable", "workspace item identity is unavailable")
		return
	}
	writeWorkspaceFileCoordinationError(w, err)
}
