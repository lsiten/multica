package daemon

import (
	"errors"
	"path/filepath"

	"github.com/google/uuid"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

func validVerifiedWorkspaceHandoffTrash(command protocol.LocalReviewCommand) bool {
	operation := command.FileOperation
	admission, err := uuid.Parse(command.FileOperationID)
	if err != nil || admission == uuid.Nil || command.CommandID == "" || command.ActorID == "" ||
		command.Scope == "checkout" || operation == nil || operation.ExpectedSHA256 == "" || operation.Validate() != nil {
		return false
	}
	folder := command.Action == protocol.WorkspaceVerifiedFolderHandoffTrash
	return operation.ExpectedDirectory == folder && (!folder || (command.RelativePath == operation.Path && command.FileID == operation.ExpectedFileID &&
		(command.TaskID == "") != (command.ProjectResourceID == "")))
}

func verifiedWorkspaceHandoffTrashPath(resolved, owner, requested string) (string, error) {
	if selected, err := filepath.EvalSymlinks(requested); err == nil {
		if relative, err := filepath.Rel(resolved, selected); err == nil && filepath.IsLocal(relative) {
			resolved = selected
		}
	}
	if canonicalOwner, err := filepath.EvalSymlinks(owner); err == nil {
		if relative, err := filepath.Rel(canonicalOwner, resolved); err == nil && filepath.IsLocal(relative) &&
			relative != "." && !protocol.ValidWorkspaceOperationPath(filepath.ToSlash(relative)) {
			return "", errors.New("workspace handoff source directory unavailable")
		}
	}
	return resolved, nil
}
