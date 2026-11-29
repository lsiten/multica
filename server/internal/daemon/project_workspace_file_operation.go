package daemon

import (
	"context"
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"github.com/google/uuid"
	"github.com/multica-ai/multica/server/internal/daemon/workspacefiles"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

func (d *Daemon) projectWorkspaceFileRoot(command protocol.LocalReviewCommand, path string) (os.FileInfo, bool) {
	if !d.environmentServiceOwner || !workspacefiles.SupportsHandoff() || command.TaskID != "" ||
		command.ProjectResourceID == "" || command.WorkspaceID == "" || command.RuntimeID == "" || strings.TrimSpace(command.ActorID) == "" ||
		command.Path != command.DirectoryRoot || !filepath.IsAbs(command.Path) ||
		(command.Scope != "" && command.Scope != "directory") ||
		!d.environmentRuntimeOwnedHere(environmentOperationScope{WorkspaceID: command.WorkspaceID, RuntimeID: command.RuntimeID}) {
		return nil, false
	}
	cache, err := filepath.EvalSymlinks(d.cfg.WorkspacesRoot)
	if err != nil {
		return nil, false
	}
	journal := filepath.Join(cache, workspaceFileStorageDirectory)
	// A registered working root may not expose or relocate the private journal.
	if projectWorkspaceFileContains(path, journal) || projectWorkspaceFileContains(journal, path) {
		return nil, false
	}
	working, err := os.Lstat(path)
	if err != nil || !working.IsDir() {
		return nil, false
	}
	storage, err := os.Stat(cache)
	if err != nil || !workspacefiles.SameWorkspaceFileDevice(working, storage) {
		return nil, false
	}
	return working, true
}

func projectWorkspaceFileContains(parent, child string) bool {
	relative, err := filepath.Rel(parent, child)
	return err == nil && filepath.IsLocal(relative)
}

func (d *Daemon) runProjectWorkspaceFileOperation(ctx context.Context, command protocol.LocalReviewCommand) protocol.LocalReviewResult {
	result := protocol.LocalReviewResult{ClaimToken: command.ClaimToken}
	reject := func(message string) protocol.LocalReviewResult {
		result.Error = message
		result.FileOperationRejected = command.Action == "file_operation"
		return result
	}
	if err := localReviewOperations.Lock(ctx); err != nil {
		return reject("project file operations are busy")
	}
	defer localReviewOperations.Unlock()
	path, err := resolveProjectDirectoryReadPath(command)
	if err != nil {
		return reject("project file operation root is unavailable")
	}
	identity, supported := d.projectWorkspaceFileRoot(command, path)
	if !supported {
		return reject("project file operations require the owning managed runtime and a compatible working directory")
	}
	request := worktreeReviewRequest{
		Action: command.Action, Path: command.Path, WorkspaceID: command.WorkspaceID, RuntimeID: command.RuntimeID,
		ProjectResourceID: command.ProjectResourceID, ActorID: command.ActorID, Scope: command.Scope,
		Offset: command.Offset, Limit: command.Limit, FileOperation: command.FileOperation,
		CommandID: command.CommandID, FileOperationID: command.FileOperationID,
	}
	if request.Action == "file_operation" {
		admission, err := uuid.Parse(request.FileOperationID)
		if err != nil || admission == uuid.Nil || strings.TrimSpace(request.CommandID) == "" || len(request.CommandID) > 128 ||
			request.FileOperation == nil || request.FileOperation.Validate() != nil ||
			((request.FileOperation.Kind == protocol.WorkspaceMove || request.FileOperation.Kind == protocol.WorkspaceTrash) && request.FileOperation.ExpectedFileID == "") {
			return reject("invalid admitted project file operation")
		}
	}
	scope := pagedReviewContext{request: request, path: path, projectFileRoot: identity}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "/project-directory/files", nil)
	if err != nil {
		return reject("project file operation request is unavailable")
	}
	capture := &localReviewCapture{header: http.Header{}, status: http.StatusOK}
	if command.Action == "file_operation" {
		d.reviewFileOperation(capture, req, scope)
	} else {
		d.workspaceTrashRead(capture, req, scope)
	}
	if capture.status != http.StatusOK {
		result.Error = strings.TrimSpace(capture.body.String())
		result.EffectsUnknown = capture.header.Get(workspaceFileEffectsUnknownHeader) == "true"
		result.FileOperationRejected = capture.header.Get(workspaceFileRejectedHeader) == "true"
		result.FileOperationDestinationExists = capture.header.Get(workspaceFileDestinationExistsHeader) == "true"
		return result
	}
	result.Page = append(result.Page, capture.body.Bytes()...)
	return result
}

func (s *environmentProcessService) projectWorkspaceFileMutationScope(input protocol.LocalReviewCommand) environmentMutationScope {
	scope := environmentMutationScope{WorkspaceID: input.WorkspaceID}
	path, err := resolveProjectDirectoryReadPath(input)
	if err != nil || s.daemon == nil {
		scope.broaden()
		scope.Global = true
		return scope
	}
	if _, supported := s.daemon.projectWorkspaceFileRoot(input, path); !supported {
		scope.broaden()
		scope.Global = true
		return scope
	}
	scope.addPath(path)
	namespace := workspaceFileStorageNamespace(input.WorkspaceID, path)
	scope.addKey("file-operations:" + namespace)
	storage := filepath.Join(s.daemon.cfg.WorkspacesRoot, namespace)
	if _, err := os.Lstat(storage); err == nil {
		scope.addPath(storage)
	} else if !os.IsNotExist(err) {
		scope.Global = true
	}
	return scope
}
