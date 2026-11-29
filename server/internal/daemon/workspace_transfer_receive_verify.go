package daemon

import (
	"context"
	"errors"
	"os"

	"github.com/multica-ai/multica/server/internal/daemon/workspacefiles"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

var errWorkspaceHandoffDestinationChanged = errors.New("workspace handoff destination could not be verified")

func (d *Daemon) verifyWorkspaceHandoffDestination(ctx context.Context, scope workspaceReceiveScope, digest string) (*protocol.WorkspaceTransferReceiveResult, error) {
	path, err := d.workspaceReceivePath(ctx, scope)
	if err != nil {
		return nil, err
	}
	info, err := os.Lstat(path)
	if err != nil || !info.IsDir() {
		return nil, errWorkspaceHandoffDestinationChanged
	}
	root, err := os.OpenRoot(path)
	if err != nil {
		return nil, errWorkspaceHandoffDestinationChanged
	}
	defer root.Close()
	opened, err := root.Stat(".")
	if err != nil || !os.SameFile(info, opened) {
		return nil, errWorkspaceHandoffDestinationChanged
	}
	verify := workspacefiles.VerifyHandoffFile
	if scope.folder {
		if d.localPathLocks == nil || !d.workspaceFolderHandoffPathAllowed(path, scope.relative, true) {
			return nil, errWorkspaceHandoffDestinationChanged
		}
		release, ok := d.localPathLocks.guardReviewPaths([]string{path})
		if !ok {
			return nil, errWorkspaceHandoffDestinationChanged
		}
		defer release()
		verify = workspacefiles.VerifyHandoffFolder
	}
	if err := verify(ctx, workspacefiles.HandoffPath{Root: root, Path: scope.relative}, digest); err != nil {
		return nil, errWorkspaceHandoffDestinationChanged
	}
	if !d.workspaceReceiveTargetStillBound(ctx, scope, path, info) {
		return nil, errWorkspaceHandoffDestinationChanged
	}
	return &protocol.WorkspaceTransferReceiveResult{State: protocol.WorkspaceTransferReceivePublished, SHA256: digest}, nil
}
