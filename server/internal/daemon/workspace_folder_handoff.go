package daemon

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"sync"

	"github.com/multica-ai/multica/server/internal/daemon/workspacefiles"
	"github.com/multica-ai/multica/server/internal/workspacetransfer"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

var errWorkspaceFolderHandoffSource = errors.New("workspace folder source is unavailable")

func (d *Daemon) openWorkspaceFolderHandoff(ctx context.Context, command protocol.LocalReviewCommand) (workspaceDownloadSource, error) {
	if !workspacefiles.SupportsHandoff() || d.localPathLocks == nil {
		return workspaceDownloadSource{}, workspacefiles.ErrHandoffUnavailable
	}
	if command.SnapshotID != "" {
		return workspaceDownloadSource{}, errWorkspaceDownloadCommand
	}
	scope := workspaceReceiveScope{
		workspace: command.WorkspaceID, runtime: command.RuntimeID, task: command.TaskID, resource: command.ProjectResourceID,
		kind: command.Scope, root: command.DirectoryRoot, path: command.Path, relative: command.RelativePath,
		folder: true,
	}
	path, err := d.workspaceReceivePath(ctx, scope)
	if err != nil {
		return workspaceDownloadSource{}, errWorkspaceFolderHandoffSource
	}
	if !d.workspaceFolderHandoffPathAllowed(path, scope.relative, true) {
		return workspaceDownloadSource{}, errWorkspaceFolderHandoffSource
	}
	release, ok := d.localPathLocks.guardReviewPaths([]string{path})
	if !ok {
		return workspaceDownloadSource{}, errWorkspaceFolderHandoffSource
	}
	defer release()
	root, err := openWorkspaceLocalHandoffRoot(path)
	if err != nil {
		return workspaceDownloadSource{}, errWorkspaceFolderHandoffSource
	}
	defer root.Close()
	current, err := d.workspaceReceivePath(ctx, scope)
	if err != nil || current != path || !workspaceLocalHandoffRootStillNamed(root, path) {
		return workspaceDownloadSource{}, errWorkspaceFolderHandoffSource
	}
	return d.spoolWorkspaceFolderHandoff(ctx, scope, root, path)
}

func (d *Daemon) workspaceFolderHandoffPathAllowed(path, relative string, readingTree bool) bool {
	cache, err := filepath.EvalSymlinks(d.cfg.WorkspacesRoot)
	if err != nil || workspacefiles.IsHandoffStagingPath(path) {
		return false
	}
	selected := filepath.Join(path, filepath.FromSlash(relative))
	journal := filepath.Join(cache, workspaceFileStorageDirectory)
	return !projectWorkspaceFileContains(journal, selected) && (!readingTree || !projectWorkspaceFileContains(selected, journal))
}

func (d *Daemon) spoolWorkspaceFolderHandoff(ctx context.Context, scope workspaceReceiveScope, root *os.Root, path string) (workspaceDownloadSource, error) {
	temp, err := workspaceFolderHandoffTempRoot(path)
	if err != nil {
		return workspaceDownloadSource{}, errWorkspaceFolderHandoffSource
	}
	dir, err := os.MkdirTemp(temp, "multica-workspace-folder-send-")
	if err != nil {
		return workspaceDownloadSource{}, errWorkspaceFolderHandoffSource
	}
	storage, err := os.OpenRoot(dir)
	if err != nil {
		os.Remove(dir)
		return workspaceDownloadSource{}, errWorkspaceFolderHandoffSource
	}
	archive, err := workspacefiles.ExportHandoffFolder(ctx, workspacefiles.HandoffPath{Root: root, Path: scope.relative}, storage)
	storage.Close()
	if err != nil {
		os.Remove(dir)
		if ctx.Err() != nil {
			return workspaceDownloadSource{}, ctx.Err()
		}
		return workspaceDownloadSource{}, errWorkspaceFolderHandoffSource
	}
	closeArchive := sync.OnceValue(func() error { return errors.Join(archive.Close(), os.Remove(dir)) })
	if !workspaceLocalHandoffRootStillNamed(root, path) || !d.environmentRuntimeOwnedHere(scope.runtimeScope()) {
		closeArchive()
		return workspaceDownloadSource{}, errWorkspaceFolderHandoffSource
	}
	manifest := archive.Manifest()
	return workspaceDownloadSource{file: archive, manifest: workspacetransfer.Manifest{Size: manifest.Bytes, SHA256: manifest.SHA256}, close: closeArchive}, nil
}

func workspaceFolderHandoffTempRoot(workspace string) (string, error) {
	temp, err := filepath.EvalSymlinks(os.TempDir())
	if err != nil {
		return "", err
	}
	if projectWorkspaceFileContains(workspace, temp) {
		return "", errWorkspaceReceiveTarget
	}
	return temp, nil
}

func openWorkspaceFolderReceiveArchive(workspace string) (*os.File, error) {
	temp, err := workspaceFolderHandoffTempRoot(workspace)
	if err != nil {
		return nil, err
	}
	file, err := os.CreateTemp(temp, "multica-workspace-folder-recv-")
	if err != nil {
		return nil, err
	}
	// Publication is only available where the archive can be unlinked while open.
	if err := os.Remove(file.Name()); err != nil {
		return nil, errors.Join(err, file.Close(), os.Remove(file.Name()))
	}
	return file, nil
}
