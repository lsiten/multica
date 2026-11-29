package handler

import (
	"encoding/json"
	"net/http"
	"strings"

	obsmetrics "github.com/multica-ai/multica/server/internal/metrics"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

type localReviewDirectoryInput struct {
	userID, taskID, projectResourceID, runtimeID, path, scope, action string
	allowOfflineReceipt                                               bool
}

type localReviewDirectory struct {
	binding               DocumentCommentResource
	directoryRoot         string
	daemonID              string
	fileOperationsAllowed bool
}

func (h *Handler) authorizeLocalReviewDirectory(w http.ResponseWriter, r *http.Request, input localReviewDirectoryInput) (localReviewDirectory, bool) {
	workspaceID := parseUUID(ctxWorkspaceID(r.Context()))
	binding := DocumentCommentResource{Kind: "workspace_file"}
	if input.projectResourceID != "" {
		path, runtimeID, ok := h.authorizeProjectDirectoryRead(w, r, input)
		if !ok {
			return localReviewDirectory{}, false
		}
		resource, err := h.Queries.GetProjectResourceInWorkspace(r.Context(), db.GetProjectResourceInWorkspaceParams{ID: parseUUID(input.projectResourceID), WorkspaceID: workspaceID})
		if err != nil || resource.ResourceType != "local_directory" {
			writeError(w, http.StatusNotFound, "project directory not found")
			return localReviewDirectory{}, false
		}
		var ref localDirectoryRef
		if json.Unmarshal(resource.ResourceRef, &ref) != nil {
			writeError(w, http.StatusBadRequest, "invalid project directory")
			return localReviewDirectory{}, false
		}
		if input.scope != "checkout" && path != ref.LocalPath {
			writeError(w, http.StatusBadRequest, "path must match the project directory")
			return localReviewDirectory{}, false
		}
		binding.WorkDir, binding.RuntimeID = path, runtimeID
		binding.ProjectResourceID, binding.ProjectID = uuidToString(resource.ID), uuidToString(resource.ProjectID)
		binding.OwnerKind, binding.OwnerID = "project_resource", binding.ProjectResourceID
		return localReviewDirectory{binding: binding, directoryRoot: ref.LocalPath, daemonID: ref.DaemonID}, true
	}

	id, ok := parseUUIDOrBadRequest(w, input.taskID, "task_id")
	if !ok {
		return localReviewDirectory{}, false
	}
	task, err := h.Queries.GetAgentTaskInWorkspace(r.Context(), db.GetAgentTaskInWorkspaceParams{ID: id, WorkspaceID: workspaceID})
	if err != nil {
		writeError(w, http.StatusNotFound, "task not found")
		return localReviewDirectory{}, false
	}
	binding.TaskID, binding.RuntimeID = uuidToString(task.ID), uuidToString(task.RuntimeID)
	runtime, _, ok := h.requireRuntimeReadAccess(w, r, obsmetrics.RuntimeLookupSourceRuntimeAPI, binding.RuntimeID)
	if !ok {
		return localReviewDirectory{}, false
	}
	owner := uuidToString(runtime.OwnerID) == input.userID
	if task.IssueID.Valid {
		issue, ok := h.loadIssueForUser(w, r, uuidToString(task.IssueID))
		if !ok {
			return localReviewDirectory{}, false
		}
		binding.ProjectID = uuidToString(issue.ProjectID)
	} else if !owner {
		writeError(w, http.StatusForbidden, "only the runtime owner can review this run")
		return localReviewDirectory{}, false
	}
	switch input.action {
	case "workspace_trash", "file_operation", "edit", "merge_edit":
		if !owner {
			writeError(w, http.StatusForbidden, "only the runtime owner can edit files")
			return localReviewDirectory{}, false
		}
	}
	binding.WorkDir = task.WorkDir.String
	if binding.WorkDir == "" {
		writeError(w, http.StatusConflict, "task has not reported a worktree")
		return localReviewDirectory{}, false
	}
	if input.path != "" {
		base := strings.TrimRight(strings.ReplaceAll(binding.WorkDir, "\\", "/"), "/")
		selected := strings.ReplaceAll(input.path, "\\", "/")
		if selected != base && !strings.HasPrefix(selected, base+"/") {
			writeError(w, http.StatusBadRequest, "repository is outside task worktree")
			return localReviewDirectory{}, false
		}
		binding.WorkDir = input.path
	}
	binding, ok = h.bindWorkspaceFileTaskOwner(w, r, documentCommentScope{userID: input.userID, workspaceID: workspaceID}, task, binding)
	return localReviewDirectory{binding: binding, fileOperationsAllowed: owner}, ok
}
