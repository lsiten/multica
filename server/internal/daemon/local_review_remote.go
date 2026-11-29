package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"time"

	"github.com/multica-ai/multica/server/pkg/protocol"
)

type localReviewCapture struct {
	header http.Header
	status int
	body   bytes.Buffer
}

func (w *localReviewCapture) Header() http.Header    { return w.header }
func (w *localReviewCapture) WriteHeader(status int) { w.status = status }
func (w *localReviewCapture) Write(data []byte) (int, error) {
	if w.body.Len()+len(data) > 12<<20 {
		return 0, fmt.Errorf("review response too large")
	}
	return w.body.Write(data)
}

// runRemoteReview reuses the same task ownership and filesystem locks as local IPC.
func (d *Daemon) runRemoteReview(ctx context.Context, command protocol.LocalReviewCommand) protocol.LocalReviewResult {
	result := protocol.LocalReviewResult{ClaimToken: command.ClaimToken}
	if d.findRuntime(command.RuntimeID) == nil {
		result.Error = "runtime is no longer registered here"
		result.FileOperationRejected = command.Action == protocol.WorkspaceLocalHandoffCopy
		return result
	}
	if protocol.IsRetiredLocalReviewAction(command.Action) {
		result.Error = protocol.LocalReviewWritesRetired
		return result
	}
	if command.Action == protocol.WorkspaceItemAction && (command.Environment != nil || (!d.environmentServiceOwner && !d.environmentProcessMode())) {
		result.Error = "workspace item requires the managed environment service"
		return result
	}
	if (command.Action == protocol.WorkspaceLocalHandoffCopy || command.Action == protocol.WorkspaceLocalHandoffRecoverMove) &&
		(command.Environment != nil || (!d.environmentServiceOwner && !d.environmentProcessMode())) {
		result.Error = "local workspace copy requires the managed environment service"
		result.FileOperationRejected = true
		return result
	}
	if protocol.IsWorkspaceGitHandoffAction(command.Action) {
		if command.Environment != nil || (!d.environmentServiceOwner && !d.environmentProcessMode()) {
			result.Error = "Git handoff requires the managed environment service"
			return result
		}
	} else if command.WorkspaceGitHandoff != nil {
		result.Error = errWorkspaceGitHandoffCommand.Error()
		return result
	}
	if (protocol.IsWorkspaceTransferReceiveAction(command.Action) || protocol.IsWorkspaceFolderHandoffSourceAction(command.Action)) &&
		(command.Environment != nil || (!d.environmentServiceOwner && !d.environmentProcessMode())) {
		result.Error = "workspace receive requires the managed environment service"
		return result
	}
	if protocol.IsWorkspaceReviewPeerAction(command.Action) && (command.Environment != nil || (!d.environmentServiceOwner && !d.environmentProcessMode())) {
		result.Error = "workspace review peer requires the managed environment service"
		return result
	}
	verifiedTrash := command.Action == protocol.WorkspaceVerifiedHandoffTrash || command.Action == protocol.WorkspaceVerifiedFolderHandoffTrash
	if (verifiedTrash && (command.Environment != nil || !validVerifiedWorkspaceHandoffTrash(command))) ||
		(!verifiedTrash && command.FileOperation != nil && command.FileOperation.ExpectedDirectory) {
		result.Error = "invalid admitted workspace handoff trash"
		result.FileOperationRejected = true
		return result
	}
	if command.Action == "environment" || command.Environment != nil {
		return d.runRemoteEnvironment(ctx, command)
	}
	if (command.Action == "file_operation" || command.FileOperationID != "") && !d.environmentServiceOwner && !d.environmentProcessMode() {
		result.Error = "file operations require the managed environment service"
		result.FileOperationRejected = command.Action == "file_operation" && command.ProjectResourceID != ""
		return result
	}
	// Delegate the physical (Git/filesystem) review work to the owned environment
	// service before any Git/filesystem business work. The control parent retains
	// the server claim/result/PAT transport (localReviewLoop); the child runs the
	// same handler and its result is reconstructed, using the private artifact
	// handoff for oversized results. Double-gated: the service owner never routes
	// (it runs locally), and only environment-process mode takes this path.
	if !d.environmentServiceOwner && d.environmentProcessMode() {
		client, err := d.ensureEnvironmentProcess(ctx)
		if err != nil {
			if command.Action == protocol.WorkspaceLocalHandoffCopy {
				result.Error = "local workspace copy environment service unavailable"
				result.FileOperationRejected = true
				return result
			}
			result.Error = err.Error()
			result.FileOperationRejected = command.Action == "file_operation" && command.ProjectResourceID != ""
			return result
		}
		routed, err := client.routeReviewToChild(ctx, command)
		if err != nil {
			if command.Action == protocol.WorkspaceLocalHandoffCopy {
				result.Error = "local workspace copy could not be confirmed"
				result.EffectsUnknown = true
				return result
			}
			result.Error = err.Error()
			return result
		}
		return routed
	}
	if command.Action == protocol.WorkspaceItemAction {
		return d.runWorkspaceItem(ctx, command)
	}
	if command.Action == protocol.WorkspaceLocalHandoffCopy || command.Action == protocol.WorkspaceLocalHandoffRecoverMove {
		return d.runWorkspaceLocalHandoff(ctx, command)
	}
	if protocol.IsWorkspaceGitHandoffAction(command.Action) {
		return d.runWorkspaceGitHandoff(ctx, command)
	}
	if protocol.IsWorkspaceTransferReceiveAction(command.Action) {
		return d.runWorkspaceReceive(ctx, command)
	}
	if protocol.IsWorkspaceTransferAction(command.Action) {
		return d.runWorkspaceDownload(ctx, command)
	}
	if protocol.IsWorkspaceReviewPeerAction(command.Action) {
		return d.runWorkspaceReviewPeer(ctx, command)
	}
	if verifiedTrash {
		command.Action = "file_operation"
	}
	if command.ProjectResourceID != "" {
		if protocol.IsProjectWorkspaceFileOperation(command.Action) {
			return d.runProjectWorkspaceFileOperation(ctx, command)
		}
		return d.runProjectDirectoryRead(ctx, command)
	}
	input := worktreeReviewRequest{TaskID: command.TaskID, WorkspaceID: command.WorkspaceID, Path: command.Path, Target: command.Target, SnapshotID: command.SnapshotID, Scope: command.Scope, Action: "read"}
	input.VersionID, input.FilePath, input.RelativePath, input.Offset, input.Limit = command.VersionID, command.FilePath, command.RelativePath, command.Offset, command.Limit
	input.Recursive = command.Recursive
	input.GitScope, input.CommitSHA = command.GitScope, command.CommitSHA
	input.GitMetadataOnly = command.GitMetadataOnly
	if command.Scope == "checkout" {
		input.RuntimeID = command.RuntimeID
	}
	input.FileOperation = command.FileOperation
	input.FileOperationID = command.FileOperationID
	input.FileID = command.FileID
	input.Side = command.Side
	input.IndexSide = command.IndexSide
	input.IndexID, input.Branch, input.Head, input.Message, input.Paths = command.IndexID, command.Branch, command.Head, command.Message, command.Paths
	input.CommandID = command.ID
	if command.CommandID != "" {
		input.CommandID = command.CommandID
	}
	input.ActorID, input.Comment = command.ActorID, command.Comment
	input.EditBase, input.EditNew, input.EditBaseSHA = command.EditBase, command.EditNew, command.EditBaseSHA
	verification := input
	verification.RuntimeID = command.RuntimeID
	directoryTask, err := d.reviewDirectoryTask(ctx, verification)
	if err != nil {
		result.Error = err.Error()
		return result
	}
	input.TaskID = directoryTask
	var page json.RawMessage
	call := func(action string) (worktreeReviewResponse, error) {
		input.Action = action
		data, err := json.Marshal(input)
		if err != nil {
			return worktreeReviewResponse{}, err
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, "/worktrees/review", bytes.NewReader(data))
		if err != nil {
			return worktreeReviewResponse{}, err
		}
		if action == "workspace_files" && input.Recursive != nil && !*input.Recursive {
			caller := workspaceDirectoryCaller{actorID: command.ActorID, runtimeID: command.RuntimeID, taskID: command.TaskID}
			req = req.WithContext(context.WithValue(req.Context(), workspaceDirectoryCallerKey{}, caller))
		}
		req.Header.Set("Authorization", "Bearer "+d.client.Token())
		req.Header.Set("X-Multica-Profile", d.cfg.Profile)
		w := &localReviewCapture{header: http.Header{}, status: http.StatusOK}
		d.reviewOperationHandler(true)(w, req)
		if w.status != http.StatusOK {
			if w.header.Get(workspaceFileEffectsUnknownHeader) == "true" {
				return worktreeReviewResponse{}, errors.Join(errWorkspaceFileEffectsUnknown, fmt.Errorf("%s", w.body.String()))
			}
			if w.header.Get(workspaceFileRejectedHeader) == "true" {
				result.FileOperationDestinationExists = w.header.Get(workspaceFileDestinationExistsHeader) == "true"
				return worktreeReviewResponse{}, errors.Join(errWorkspaceFileRejected, fmt.Errorf("%s", w.body.String()))
			}
			return worktreeReviewResponse{}, fmt.Errorf("%s", w.body.String())
		}
		if isPagedReviewRead(action) || action == "file_operation" || input.VersionID != "" {
			page = append(json.RawMessage{}, w.body.Bytes()...)
			return worktreeReviewResponse{}, nil
		}
		var response worktreeReviewResponse
		err = json.Unmarshal(w.body.Bytes(), &response)
		return response, err
	}
	var response worktreeReviewResponse
	err = nil
	switch command.Action {
	case "git_history", "git_manifest", "workspace_trash", "file_operation", "index", "read", "branches", "repositories", "versions", "manifest", "files", "file", "context", "content", "workspace_files", "file_content", "commits", "lease":
		response, err = call(command.Action)
	case "edit", "merge_edit":
		input.Action = command.Action
		data, mErr := json.Marshal(input)
		if mErr != nil {
			result.Error = mErr.Error()
			return result
		}
		editReq, mErr := http.NewRequestWithContext(ctx, http.MethodPost, "/worktrees/review", bytes.NewReader(data))
		if mErr != nil {
			result.Error = mErr.Error()
			return result
		}
		editReq.Header.Set("Authorization", "Bearer "+d.client.Token())
		editReq.Header.Set("X-Multica-Profile", d.cfg.Profile)
		editW := &localReviewCapture{header: http.Header{}, status: http.StatusOK}
		d.reviewOperationHandler(true)(editW, editReq)
		if editW.status != http.StatusOK {
			result.Error = editW.body.String()
			result.EffectsUnknown = editW.header.Get(workspaceFileEffectsUnknownHeader) == "true"
			result.FileOperationRejected = editW.header.Get(workspaceFileRejectedHeader) == "true"
			return result
		}
		result.Edit = editW.body.Bytes()
		return result
	default:
		result.Error = "unknown local review command"
		return result
	}
	if err != nil {
		result.Error = err.Error()
		result.EffectsUnknown = errors.Is(err, errWorkspaceFileEffectsUnknown)
		result.FileOperationRejected = errors.Is(err, errWorkspaceFileRejected)
		return result
	}
	if command.Action == "branches" {
		result.Branches = response.Branches
		return result
	}
	if isPagedReviewRead(command.Action) || command.Action == "file_operation" || input.VersionID != "" {
		result.Page = page
		var view pagedReviewManifest
		if json.Unmarshal(page, &view) == nil {
			result.MergedCommit = view.Review.MergedCommit
		}
		return result
	}
	result.Snapshot, err = json.Marshal(response.Snapshot)
	if err != nil {
		result.Error = "could not encode review snapshot"
		return result
	}
	result.MergedCommit = response.Review.MergedCommit
	result.Review, err = json.Marshal(response.Review)
	if err != nil {
		result.Error = "could not encode runtime review record"
	}
	return result
}

func (d *Daemon) reportLocalReview(ctx context.Context, path, commandID string, result protocol.LocalReviewResult) {
	for attempt := range 5 {
		err := d.client.postJSON(ctx, path, result, nil)
		var requestErr *requestError
		// The relay has discarded the claim, so retrying cannot acknowledge it.
		if err == nil || (errors.As(err, &requestErr) && requestErr.StatusCode == http.StatusGone) {
			return
		}
		if attempt == 4 {
			d.logger.Warn("local review result unacknowledged", "command_id", commandID)
			return
		}
		timer := time.NewTimer(localReviewPollInterval)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
	}
}
