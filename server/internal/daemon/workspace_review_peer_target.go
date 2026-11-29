package daemon

import (
	"context"
	"os"
	"path/filepath"

	"github.com/multica-ai/multica/server/internal/daemon/workspacefiles"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

type workspaceReviewPeerTarget struct {
	path      string
	info      os.FileInfo
	bound     string
	boundInfo os.FileInfo
}

func (d *Daemon) resolveWorkspaceReviewPeerTarget(ctx context.Context, scope workspaceReviewPeerScope) (workspaceReviewPeerTarget, error) {
	target := workspaceReviewPeerTarget{}
	path, err := filepath.EvalSymlinks(scope.path)
	if err != nil {
		return target, errWorkspaceReviewPeerScope
	}
	bound := scope.root
	if scope.task != "" {
		// The review engine verifies continuation and external directory
		// provenance. Checkout mode avoids repairing a legacy record here.
		request := worktreeReviewRequest{WorkspaceID: scope.workspace, RuntimeID: scope.runtime, TaskID: scope.task, Path: scope.path, Scope: "checkout"}
		resolved, owner, err := d.resolveReviewDirectory(ctx, request)
		if err != nil || !workspaceReviewWithin(resolved, path) {
			return target, errWorkspaceReviewPeerScope
		}
		// Managed directories have an owner root. External checkouts and
		// archived links use provenance records outside the bound directory.
		bound = resolved
		if physicalOwner, err := filepath.EvalSymlinks(owner); err == nil && workspaceReviewWithin(physicalOwner, resolved) {
			bound = physicalOwner
		}
	}
	bound, err = filepath.EvalSymlinks(bound)
	if err != nil || !workspaceReviewWithin(bound, path) || workspacefiles.IsHandoffStagingPath(path) {
		return target, errWorkspaceReviewPeerScope
	}
	info, err := os.Lstat(path)
	if err != nil || !info.IsDir() {
		return target, errWorkspaceReviewPeerScope
	}
	boundInfo, err := os.Lstat(bound)
	if err != nil || !boundInfo.IsDir() {
		return target, errWorkspaceReviewPeerScope
	}
	return workspaceReviewPeerTarget{path: path, info: info, bound: bound, boundInfo: boundInfo}, nil
}

func workspaceReviewWithin(root, path string) bool {
	relative, err := filepath.Rel(root, path)
	return err == nil && (relative == "." || protocol.ValidWorkspaceOperationPath(filepath.ToSlash(relative)))
}

func (target workspaceReviewPeerTarget) unchanged() bool {
	path, err := os.Lstat(target.path)
	if err != nil || !os.SameFile(target.info, path) {
		return false
	}
	if target.path == target.bound {
		return os.SameFile(target.boundInfo, path)
	}
	bound, err := os.Lstat(target.bound)
	return err == nil && os.SameFile(target.boundInfo, bound)
}

func (target workspaceReviewPeerTarget) resolve(selector string) (string, error) {
	if selector != "" && !protocol.ValidWorkspaceOperationPath(selector) {
		return "", errWorkspaceReviewPeerScope
	}
	path, err := filepath.EvalSymlinks(filepath.Join(target.path, filepath.FromSlash(selector)))
	if err != nil || !workspaceReviewWithin(target.path, path) {
		return "", errWorkspaceReviewPeerScope
	}
	return path, nil
}
