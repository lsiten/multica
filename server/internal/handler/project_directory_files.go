package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"

	"github.com/jackc/pgx/v5/pgtype"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

type ChatProjectDirectoryResponse struct {
	ProjectResourceID string `json:"project_resource_id"`
	DaemonID          string `json:"daemon_id"`
	RuntimeID         string `json:"runtime_id,omitempty"`
	Path              string `json:"path"`
	Label             string `json:"label,omitempty"`
}

func projectDirectoryRuntime(runtimes []db.AgentRuntime, daemonID, userID string) *db.AgentRuntime {
	var selected *db.AgentRuntime
	for i := range runtimes {
		runtime := &runtimes[i]
		if runtime.DaemonID.String != daemonID || runtime.RuntimeMode != "local" || uuidToString(runtime.OwnerID) != userID {
			continue
		}
		if selected == nil || (runtime.Status != "offline" && selected.Status == "offline") || ((runtime.Status == "offline") == (selected.Status == "offline") && runtimeSeenAfter(runtime, selected)) {
			selected = runtime
		}
	}
	return selected
}

func (h *Handler) projectFileDirectories(ctx context.Context, workspaceID, projectID pgtype.UUID, userID string) ([]ChatProjectDirectoryResponse, error) {
	resources, err := h.Queries.ListProjectResourcesInWorkspace(ctx, db.ListProjectResourcesInWorkspaceParams{ProjectID: projectID, WorkspaceID: workspaceID})
	if err != nil {
		return nil, err
	}
	runtimes, err := h.Queries.ListAgentRuntimes(ctx, workspaceID)
	if err != nil {
		return nil, err
	}
	directories := make([]ChatProjectDirectoryResponse, 0)
	for _, resource := range resources {
		if resource.ResourceType != "local_directory" {
			continue
		}
		var ref localDirectoryRef
		if json.Unmarshal(resource.ResourceRef, &ref) != nil || ref.LocalPath == "" || ref.DaemonID == "" {
			continue
		}
		directory := ChatProjectDirectoryResponse{ProjectResourceID: uuidToString(resource.ID), DaemonID: ref.DaemonID, Path: ref.LocalPath, Label: resource.Label.String}
		if directory.Label == "" {
			directory.Label = ref.Label
		}
		if runtime := projectDirectoryRuntime(runtimes, ref.DaemonID, userID); runtime != nil {
			directory.RuntimeID = uuidToString(runtime.ID)
		}
		directories = append(directories, directory)
	}
	return directories, nil
}

func (h *Handler) authorizeProjectDirectoryRead(w http.ResponseWriter, r *http.Request, input localReviewDirectoryInput) (string, string, bool) {
	userID, resourceID, runtimeID, path := input.userID, input.projectResourceID, input.runtimeID, input.path
	id, ok := parseUUIDOrBadRequest(w, resourceID, "project_resource_id")
	if !ok {
		return "", "", false
	}
	resource, err := h.Queries.GetProjectResourceInWorkspace(r.Context(), db.GetProjectResourceInWorkspaceParams{ID: id, WorkspaceID: parseUUID(ctxWorkspaceID(r.Context()))})
	if err != nil || resource.ResourceType != "local_directory" {
		writeError(w, http.StatusNotFound, "project directory not found")
		return "", "", false
	}
	if _, ok := h.loadProjectForResource(w, r, uuidToString(resource.ProjectID)); !ok {
		return "", "", false
	}
	var ref localDirectoryRef
	if json.Unmarshal(resource.ResourceRef, &ref) != nil || ref.LocalPath == "" || ref.DaemonID == "" || !projectDirectoryContains(ref.LocalPath, path) {
		writeError(w, http.StatusBadRequest, "path must match the project directory")
		return "", "", false
	}
	var runtime *db.AgentRuntime
	if runtimeID != "" {
		// An explicit runtime can provide a capability the default lacks.
		// It must belong to the owner of the registered daemon in this workspace.
		id, ok := parseUUIDOrBadRequest(w, runtimeID, "runtime_id")
		if !ok {
			return "", "", false
		}
		bound, err := h.Queries.GetAgentRuntimeForWorkspace(r.Context(), db.GetAgentRuntimeForWorkspaceParams{ID: id, WorkspaceID: resource.WorkspaceID})
		if err == nil && bound.DaemonID.String == ref.DaemonID && bound.RuntimeMode == "local" && uuidToString(bound.OwnerID) == userID {
			runtime = &bound
		}
	} else {
		runtimes, err := h.Queries.ListAgentRuntimes(r.Context(), resource.WorkspaceID)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "cannot resolve directory runtime")
			return "", "", false
		}
		runtime = projectDirectoryRuntime(runtimes, ref.DaemonID, userID)
	}
	if runtime == nil || (runtimeID != "" && runtimeID != uuidToString(runtime.ID)) {
		writeError(w, http.StatusNotFound, "directory runtime unavailable")
		return "", "", false
	}
	if runtime.Status == "offline" && !input.allowOfflineReceipt {
		writeError(w, http.StatusConflict, "directory runtime is offline")
		return "", "", false
	}
	return path, uuidToString(runtime.ID), true
}

func projectDirectoryContains(root, selected string) bool {
	root = strings.TrimRight(strings.ReplaceAll(root, "\\", "/"), "/")
	selected = strings.ReplaceAll(selected, "\\", "/")
	if selected != root && !strings.HasPrefix(selected, root+"/") {
		return false
	}
	for _, part := range strings.Split(selected, "/") {
		if part == ".." || part == "." {
			return false
		}
	}
	return true
}
