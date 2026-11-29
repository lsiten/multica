package daemon

import (
	"context"
	"os"
	"path"
	"path/filepath"

	"github.com/multica-ai/multica/server/internal/daemon/workspacefiles"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

func (d *Daemon) runWorkspaceItem(ctx context.Context, command protocol.LocalReviewCommand) protocol.LocalReviewResult {
	result := protocol.LocalReviewResult{ClaimToken: command.ClaimToken, Error: "workspace item is unavailable"}
	scope := workspaceReviewPeerScope{
		workspace: command.WorkspaceID, runtime: command.RuntimeID, actor: command.ActorID, task: command.TaskID,
		resource: command.ProjectResourceID, path: command.Path, root: command.DirectoryRoot, kind: command.Scope,
	}
	if !d.environmentServiceOwner || !workspacefiles.SupportsHandoff() || !scope.valid() ||
		!d.environmentRuntimeOwnedHere(scope.runtimeScope()) ||
		(scope.resource != "" && (scope.path != scope.root || scope.kind != "directory")) ||
		(scope.task != "" && scope.kind != "run") || !protocol.ValidWorkspaceOperationPath(command.RelativePath) ||
		command.Environment != nil || command.FileOperation != nil || command.FileOperationID != "" {
		return result
	}
	target, err := d.resolveWorkspaceReviewPeerTarget(ctx, scope)
	if err != nil {
		return result
	}
	parent, err := d.openWorkspaceReadParent(ctx, target, command.RelativePath)
	if err != nil {
		return result
	}
	defer parent.Close()
	name := path.Base(command.RelativePath)
	info, err := parent.Lstat(name)
	if err != nil || (!info.Mode().IsRegular() && !info.IsDir()) || ctx.Err() != nil {
		return result
	}
	isDirectory := info.IsDir()
	item := &protocol.WorkspaceItemMetadata{Path: command.RelativePath, Directory: &isDirectory}
	if !isDirectory {
		source, err := openWorkspaceRegularEntry(parent, name, info)
		if err != nil {
			return result
		}
		defer source.file.Close()
		revision := workspaceFileContentRevision(source.file, source.info)
		if !source.matches(parent, name, revision) {
			return result
		}
		size := source.info.Size()
		item.Size = &size
		item.ContentRevision = revision
	}
	result.WorkspaceItem, result.Error = item, ""
	return result
}

func (d *Daemon) openWorkspaceReadParent(ctx context.Context, target workspaceReviewPeerTarget, relative string) (*os.Root, error) {
	if !protocol.ValidWorkspaceOperationPath(relative) {
		return nil, errWorkspaceReviewPeerScope
	}
	cache, err := filepath.EvalSymlinks(d.cfg.WorkspacesRoot)
	if err != nil || projectWorkspaceFileContains(filepath.Join(cache, workspaceFileStorageDirectory),
		filepath.Join(target.path, filepath.FromSlash(relative))) {
		return nil, errWorkspaceReviewPeerScope
	}
	root, err := os.OpenRoot(target.path)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	opened, err := root.Stat(".")
	if err != nil || !os.SameFile(target.info, opened) || !target.unchanged() {
		return nil, errWorkspaceReviewPeerScope
	}
	return workspacefiles.OpenWorkspaceFileParent(ctx, workspacefiles.HandoffPath{Root: root, Path: relative})
}
