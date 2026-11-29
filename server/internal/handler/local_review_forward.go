package handler

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

// ForwardLocalReview authorizes the directory. File mutations additionally
// preserve their admission, identity snapshot and terminal response together.
func (h *Handler) ForwardLocalReview(w http.ResponseWriter, r *http.Request) {
	user, ok := requireUserID(w, r)
	if !ok {
		return
	}
	if isMachineCredentialActor(r) {
		writeError(w, http.StatusForbidden, "human actor required")
		return
	}
	var input struct {
		FileOperation     *protocol.WorkspaceFileOperation `json:"file_operation,omitempty"`
		FileID            string                           `json:"file_id,omitempty"`
		IndexID           string                           `json:"index_id,omitempty"`
		IndexSide         protocol.LocalReviewIndexSide    `json:"index_side,omitempty"`
		Branch            string                           `json:"branch,omitempty"`
		Head              string                           `json:"head,omitempty"`
		Message           string                           `json:"message,omitempty"`
		Paths             []string                         `json:"paths,omitempty"`
		TaskID            string                           `json:"task_id"`
		ProjectResourceID string                           `json:"project_resource_id,omitempty"`
		GitScope          string                           `json:"git_scope,omitempty"`
		CommitSHA         string                           `json:"commit_sha,omitempty"`
		GitMetadataOnly   bool                             `json:"git_metadata_only,omitempty"`
		Scope             string                           `json:"scope,omitempty"`
		RuntimeID         string                           `json:"runtime_id,omitempty"`
		Path              string                           `json:"path"`
		Target            string                           `json:"target"`
		Action            string                           `json:"action"`
		SnapshotID        string                           `json:"snapshot_id"`
		VersionID         string                           `json:"version_id,omitempty"`
		FilePath          string                           `json:"file_path,omitempty"`
		RelativePath      string                           `json:"relative_path,omitempty"`
		Recursive         *bool                            `json:"recursive,omitempty"`
		Side              string                           `json:"side,omitempty"`
		Offset            int                              `json:"offset,omitempty"`
		Limit             int                              `json:"limit,omitempty"`
		Comment           string                           `json:"comment"`
		CommandID         string                           `json:"command_id"`
		EditBase          string                           `json:"edit_base,omitempty"`
		EditNew           string                           `json:"edit_new,omitempty"`
		EditBaseSHA       string                           `json:"edit_base_sha,omitempty"`
	}
	if json.NewDecoder(http.MaxBytesReader(w, r.Body, 512<<10)).Decode(&input) != nil {
		writeError(w, http.StatusBadRequest, "invalid review request")
		return
	}
	if input.Action == protocol.WorkspaceItemAction || input.Action == protocol.WorkspaceVerifiedHandoffTrash ||
		input.Action == protocol.WorkspaceVerifiedFolderHandoffTrash || protocol.IsWorkspaceTransferAction(input.Action) || protocol.IsWorkspaceReviewPeerAction(input.Action) {
		writeError(w, http.StatusBadRequest, "unknown review action")
		return
	}
	if input.FileOperation != nil && input.FileOperation.ExpectedSHA256 != "" {
		writeError(w, http.StatusBadRequest, "verified move requires a confirmed workspace handoff")
		return
	}
	if protocol.IsRetiredLocalReviewAction(input.Action) {
		writeError(w, http.StatusGone, protocol.LocalReviewWritesRetired)
		return
	}
	if (input.Action != "workspace_trash" && input.Action != "file_operation" && input.Action != "lease" && input.Action != "index" && input.Action != "branches" && input.Action != "repositories" && input.Action != "versions" && input.Action != "workspace_files" && input.Action != "file_content" && input.Scope != "checkout" && strings.TrimSpace(input.Target) == "") || len(input.Target) > 250 {
		writeError(w, http.StatusBadRequest, "task and target branch required")
		return
	}
	if (input.TaskID == "") == (input.ProjectResourceID == "") {
		writeError(w, http.StatusBadRequest, "exactly one task or project resource is required")
		return
	}
	if input.Scope != "" && input.Scope != "run" && input.Scope != "directory" && input.Scope != "version" && input.Scope != "checkout" {
		writeError(w, http.StatusBadRequest, "invalid review scope")
		return
	}
	if input.Scope == "checkout" && !protocol.IsCheckoutRead(input.Action) {
		writeError(w, http.StatusBadRequest, "checkout scope is read only")
		return
	}
	if !input.IndexSide.ValidFor(input.Scope, input.Action) {
		writeError(w, http.StatusBadRequest, "invalid checkout index side")
		return
	}
	if input.GitMetadataOnly && input.Action != "git_manifest" {
		writeError(w, http.StatusBadRequest, "Git metadata requires a checkout comparison")
		return
	}
	if input.Scope == "run" && input.TaskID == "" {
		writeError(w, http.StatusBadRequest, "run review scope requires a task")
		return
	}
	if input.Scope == "directory" && input.ProjectResourceID == "" {
		writeError(w, http.StatusBadRequest, "directory review scope requires a project resource")
		return
	}
	if input.Scope == "version" && input.VersionID == "" {
		writeError(w, http.StatusBadRequest, "version review scope requires a version")
		return
	}
	if input.Action == "workspace_files" && input.SnapshotID != "" &&
		(input.Recursive == nil || *input.Recursive || !protocol.ValidWorkspaceContentRevision(input.SnapshotID)) {
		writeError(w, http.StatusBadRequest, "invalid workspace directory listing revision")
		return
	}
	if input.FileID != "" {
		if input.Action != "file_content" && input.Action != "edit" && input.Action != "merge_edit" {
			writeError(w, http.StatusBadRequest, "file identity is only supported for file reads and edits")
			return
		}
		id, ok := parseUUIDOrBadRequest(w, input.FileID, "file_id")
		if !ok {
			return
		}
		input.FileID = uuidToString(id)
	}
	identityEdit := input.FileID != "" && (input.Action == "edit" || input.Action == "merge_edit")
	projectOperation := input.ProjectResourceID != "" && protocol.IsProjectWorkspaceFileOperation(input.Action)
	if input.ProjectResourceID != "" {
		if !protocol.IsProjectDirectoryRead(input.Action) && (!projectOperation || (input.Scope != "" && input.Scope != "directory")) {
			writeError(w, http.StatusForbidden, "unsupported project directory action")
			return
		}
		if projectOperation && input.RuntimeID == "" {
			writeError(w, http.StatusBadRequest, "project file operation requires a runtime")
			return
		}
	}
	switch input.Action {
	case "file_operation":
		if input.FileOperation == nil || input.FileOperation.Validate() != nil || strings.TrimSpace(input.CommandID) == "" || len(input.CommandID) > 128 {
			writeError(w, http.StatusBadRequest, "valid file operation and operation ID required")
			return
		}
		if projectOperation && (input.FileOperation.Kind == protocol.WorkspaceMove || input.FileOperation.Kind == protocol.WorkspaceTrash) && input.FileOperation.ExpectedFileID == "" {
			writeError(w, http.StatusBadRequest, "project move or trash requires the selected file identity")
			return
		}
		if input.FileOperation.ExpectedFileID != "" {
			id, ok := parseUUIDOrBadRequest(w, input.FileOperation.ExpectedFileID, "expected_file_id")
			if !ok {
				return
			}
			input.FileOperation.ExpectedFileID = uuidToString(id)
		}
	case "", "read":
		input.Action = "read"
	case "branches":
	case "index":
	case "git_history":
		if input.Scope != "checkout" || input.VersionID != "" || input.Offset < 0 || input.Limit < 0 || input.Limit > 100 {
			writeError(w, http.StatusBadRequest, "invalid Git history request")
			return
		}
	case "git_manifest":
		initial := input.VersionID == "" && input.FilePath == "" && ((input.GitScope == "branch" && strings.TrimSpace(input.Target) != "") ||
			(input.GitScope == "commit" && (len(input.CommitSHA) == 40 || len(input.CommitSHA) == 64)))
		selected := len(input.VersionID) == 64 && input.FilePath != "" && len(input.FilePath) <= 4096 &&
			input.Offset == 0 && input.GitScope == "" && input.CommitSHA == "" && !input.GitMetadataOnly
		if input.Scope != "checkout" || input.Offset < 0 || input.Limit < 0 || input.Limit > 500 || (!initial && !selected) {
			writeError(w, http.StatusBadRequest, "invalid Git comparison request")
			return
		}
	case "workspace_trash", "repositories", "versions", "manifest", "files", "file", "context", "content", "workspace_files", "file_content", "commits", "lease":
		maxLimit := 500
		if input.Action == "workspace_trash" {
			maxLimit = 100
		}
		if input.Action == "content" || input.Action == "file_content" {
			maxLimit = 64 << 10
		}
		if len(input.VersionID) > 64 || len(input.FilePath) > 4096 || len(input.RelativePath) > 4096 || input.Offset < 0 || input.Limit < 0 || input.Limit > maxLimit || (input.Action != "workspace_trash" && input.Action != "manifest" && input.Action != "repositories" && input.Action != "versions" && input.Action != "workspace_files" && input.Action != "file_content" && input.VersionID == "") || (input.Side != "" && input.Side != "old" && input.Side != "new") || (input.Action == "file_content" && strings.TrimSpace(input.RelativePath) == "" && input.FileID == "") {
			writeError(w, http.StatusBadRequest, "invalid review page request")
			return
		}
	case "edit", "merge_edit":
		if strings.TrimSpace(input.RelativePath) == "" || len(input.RelativePath) > 4096 {
			writeError(w, http.StatusBadRequest, "edited file path required")
			return
		}
		if input.Action == "edit" && len(input.EditBaseSHA) != 64 {
			writeError(w, http.StatusBadRequest, "edit base digest required")
			return
		}

	default:
		writeError(w, http.StatusBadRequest, "unknown review action")
		return
	}
	if input.Action == "file_operation" && !projectOperation {
		handled, statusErr := h.tryServeWorkspaceFileOperationStatus(r.Context(), w, ctxWorkspaceID(r.Context()), user, input.CommandID, input.FileOperation)
		if statusErr != nil {
			writeWorkspaceFileCoordinationError(w, statusErr)
			return
		}
		if handled {
			return
		}
	}
	source, ok := h.authorizeLocalReviewDirectory(w, r, localReviewDirectoryInput{
		userID: user, taskID: input.TaskID, projectResourceID: input.ProjectResourceID,
		runtimeID: input.RuntimeID, path: input.Path, scope: input.Scope, action: input.Action,
		allowOfflineReceipt: projectOperation && input.Action == "file_operation",
	})
	if !ok {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 45*time.Second)
	defer cancel()
	command := protocol.LocalReviewCommand{
		DirectoryRoot: source.directoryRoot, GitScope: input.GitScope, CommitSHA: input.CommitSHA, GitMetadataOnly: input.GitMetadataOnly,
		FileOperation: input.FileOperation,
		FileID:        input.FileID,
		WorkspaceID:   ctxWorkspaceID(r.Context()), RuntimeID: source.binding.RuntimeID,
		ProjectResourceID: source.binding.ProjectResourceID, Scope: input.Scope,
		TaskID: source.binding.TaskID, Path: source.binding.WorkDir, Target: input.Target, Action: input.Action,
		SnapshotID: input.SnapshotID, Comment: input.Comment, ActorID: user,
		CommandID: input.CommandID,
		VersionID: input.VersionID, FilePath: input.FilePath, Offset: input.Offset, Limit: input.Limit,
		RelativePath: input.RelativePath, Recursive: input.Recursive,
		Side:    input.Side,
		IndexID: input.IndexID, IndexSide: input.IndexSide, Branch: input.Branch, Head: input.Head, Message: input.Message, Paths: input.Paths,
		EditBase: input.EditBase, EditNew: input.EditNew, EditBaseSHA: input.EditBaseSHA,
	}
	var directory workspaceFileDirectory
	if input.Action == "workspace_files" || input.Action == "file_content" || input.Action == "workspace_trash" || input.Action == "file_operation" || identityEdit {
		var err error
		directory, err = h.prepareWorkspaceFileDirectory(ctx, command, source.binding)
		if err != nil {
			writeWorkspaceFileCoordinationError(w, err)
			return
		}
		if input.Action == "file_content" {
			command.RelativePath = directory.binding.RelativePath
		}
	}
	if command.ProjectResourceID != "" && (command.Action == "workspace_files" || projectOperation) {
		allowed, handled := h.checkProjectWorkspaceFileRequest(ctx, w, projectWorkspaceFileRequest{command: command, source: source, directory: directory})
		if handled {
			return
		}
		source.fileOperationsAllowed = allowed
	}
	if input.Action == "file_operation" || identityEdit {
		h.forwardWorkspaceFileOperation(w, r.WithContext(ctx), workspaceFileMutation{directory: directory, command: command})
		return
	}
	exchange, err := h.enqueueLocalReview(ctx, command)
	if err != nil {
		writeError(w, http.StatusTooManyRequests, "local review relay busy")
		return
	}
	result, err := h.localReviewRelay.wait(ctx, exchange)
	if err != nil {
		writeError(w, http.StatusGatewayTimeout, "runtime did not respond; no cloud snapshot is available")
		return
	}
	if result.Error != "" {
		if input.Action == "workspace_files" && strings.TrimSpace(result.Error) == protocol.WorkspaceDirectoryListingChanged {
			writeWorkspaceDirectoryListingChanged(w)
			return
		}
		writeError(w, http.StatusConflict, result.Error)
		return
	}
	if input.Action == "workspace_files" && (!source.fileOperationsAllowed || command.ProjectResourceID != "") {
		if err := restrictWorkspaceFileOperations(&result, source.fileOperationsAllowed); err != nil {
			writeError(w, http.StatusBadGateway, "invalid workspace directory response")
			return
		}
	}
	if input.Action == "workspace_files" || input.Action == "file_content" {
		if err := h.addWorkspaceFileIdentities(ctx, directory, command, &result); err != nil {
			if errors.Is(err, errWorkspaceDirectoryListingChanged) {
				writeWorkspaceDirectoryListingChanged(w)
				return
			}
			writeWorkspaceFileCoordinationError(w, err)
			return
		}
	}
	if input.Action == "workspace_trash" {
		if err := h.filterWorkspaceTrash(ctx, workspaceFileMutation{directory: directory, command: command}, &result); err != nil {
			writeWorkspaceFileCoordinationError(w, err)
			return
		}
	}
	result.ClaimToken = ""
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, result)
}

func (h *Handler) ClaimLocalReviewRelay(w http.ResponseWriter, r *http.Request) {
	h.claimLocalReviewRelay(w, r, false)
}

func (h *Handler) ClaimLocalReviewFileRead(w http.ResponseWriter, r *http.Request) {
	h.claimLocalReviewRelay(w, r, true)
}

func (h *Handler) claimLocalReviewRelay(w http.ResponseWriter, r *http.Request, fileReadsOnly bool) {
	runtime, ok := h.localReviewRuntime(w, r)
	if !ok {
		return
	}
	workspaceID, runtimeID := uuidToString(runtime.WorkspaceID), uuidToString(runtime.ID)
	relay := h.localReviewRelay
	var request protocol.LocalReviewClaimRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1024)).Decode(&request); err != nil && !errors.Is(err, io.EOF) {
		writeError(w, http.StatusBadRequest, "invalid workspace signal claimant")
		return
	}
	instance := protocol.LocalReviewInstance(request.InstanceToken)
	if instance == "" && request.InstanceToken != "" {
		writeError(w, http.StatusBadRequest, "invalid workspace signal claimant")
		return
	}
	claim := relay.claimNext(workspaceID, runtimeID, instance, fileReadsOnly)
	if relay.signals != nil {
		if claim.Command != nil {
			// A legacy command and a shared signal can coalesce into the same wake.
			claim.HasMore = claim.HasMore || relay.signals.pending(r.Context(), workspaceID, runtimeID, instance)
		} else if !claim.HasMore {
			var err error
			claim, err = relay.signals.claim(r.Context(), workspaceID, runtimeID, instance, fileReadsOnly)
			if err != nil {
				writeError(w, http.StatusServiceUnavailable, "workspace signaling is unavailable")
				return
			}
		}
	}
	claim.BindPeerOffer(instance)
	writeJSON(w, http.StatusOK, claim)
}

func (h *Handler) ReportLocalReviewRelay(w http.ResponseWriter, r *http.Request) {
	runtime, ok := h.localReviewRuntime(w, r)
	if !ok {
		return
	}
	var result protocol.LocalReviewResult
	if json.NewDecoder(http.MaxBytesReader(w, r.Body, 12<<20)).Decode(&result) != nil || len(result.Error) > 8000 {
		writeError(w, http.StatusBadRequest, "invalid review result")
		return
	}
	workspaceID, runtimeID := uuidToString(runtime.WorkspaceID), uuidToString(runtime.ID)
	id := chi.URLParam(r, "commandId")
	relay := h.localReviewRelay
	durable, err := h.settleWorkspaceAtomicMoveReport(r.Context(), runtime, id, result)
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "workspace move receipt could not be settled")
		return
	}
	accepted := relay.complete(workspaceID, runtimeID, id, result)
	if !accepted && relay.signals != nil {
		var err error
		if err := h.settleSharedWorkspaceFileReport(r.Context(), runtime, id, result); err != nil {
			writeError(w, http.StatusServiceUnavailable, "workspace file receipt could not be settled")
			return
		}
		accepted, err = relay.signals.complete(r.Context(), workspaceID, runtimeID, id, result)
		if !durable && errors.Is(err, errLocalReviewSignalSize) {
			writeError(w, http.StatusBadRequest, "workspace signaling result exceeds size limit")
			return
		}
		if !durable && err != nil {
			writeError(w, http.StatusServiceUnavailable, "workspace signaling is unavailable")
			return
		}
	}
	if !accepted && !durable {
		writeError(w, http.StatusGone, "review request expired or is not owned by runtime")
		return
	}
	writeJSON(w, http.StatusOK, struct{}{})
}
