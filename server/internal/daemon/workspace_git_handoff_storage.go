package daemon

import (
	"context"
	"errors"
	"os"
	"strings"

	"github.com/multica-ai/multica/server/internal/daemon/localreview"
	"github.com/multica-ai/multica/server/internal/runtimeproc"
)

const (
	workspaceGitHandoffStagingDir  = "git-handoff-staging"
	workspaceGitHandoffStagePrefix = "multica-workspace-git-handoff-"
)

type workspaceGitHandoffFile struct {
	dir  string
	file *os.File
}

func (d *Daemon) newWorkspaceGitHandoffDirectory() (workspaceGitHandoffFile, error) {
	root := d.workspaceGitHandoffStageRoot
	if root != "" {
		if err := runtimeproc.PrepareRoot(root); err != nil {
			return workspaceGitHandoffFile{}, errWorkspaceGitHandoffStorage
		}
	}
	dir, err := os.MkdirTemp(root, workspaceGitHandoffStagePrefix)
	if err != nil {
		return workspaceGitHandoffFile{}, errWorkspaceGitHandoffStorage
	}
	return workspaceGitHandoffFile{dir: dir}, nil
}

// The environment owner lock must be held before reclaiming prior sessions.
func reclaimWorkspaceGitHandoffStaging(path string) error {
	if _, err := os.Lstat(path); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	if err := runtimeproc.PrepareRoot(path); err != nil {
		return err
	}
	root, err := os.OpenRoot(path)
	if err != nil {
		return err
	}
	defer root.Close()
	directory, err := root.Open(".")
	if err != nil {
		return err
	}
	entries, err := directory.ReadDir(-1)
	if err = errors.Join(err, directory.Close()); err != nil {
		return err
	}
	for _, entry := range entries {
		if entry.IsDir() && strings.HasPrefix(entry.Name(), workspaceGitHandoffStagePrefix) {
			err = errors.Join(err, root.RemoveAll(entry.Name()))
		}
	}
	return err
}

func (f workspaceGitHandoffFile) remove() error {
	if f.file != nil {
		err := f.file.Close()
		if !errors.Is(err, os.ErrClosed) {
			return errors.Join(err, os.RemoveAll(f.dir))
		}
	}
	return os.RemoveAll(f.dir)
}

func (s workspaceGitHandoffScope) repository(path string) localreview.GitHandoffRequest {
	sel := s.selection
	identity := repoIdentity(sel.RepoURL)
	return localreview.GitHandoffRequest{
		Repository: localreview.GitHandoffRepository{
			Root: path, ProjectID: sel.ProjectID, RepositoryID: sel.RepositoryID,
			MatchesOrigin: func(origin string) bool { return repoIdentity(origin) == identity },
		},
		Selection: localreview.GitHandoffSelection{
			ID: sel.TransferID, ProjectID: sel.ProjectID, RepositoryID: sel.RepositoryID, BaseOID: sel.BaseOID, HeadOID: sel.HeadOID,
		},
	}
}

func gitHandoffRepositoryError(err error) error {
	switch {
	case errors.Is(err, localreview.ErrGitHandoffIdentity):
		return localreview.ErrGitHandoffIdentity
	case errors.Is(err, localreview.ErrGitHandoffBase):
		return localreview.ErrGitHandoffBase
	case errors.Is(err, localreview.ErrGitHandoffSelection):
		return localreview.ErrGitHandoffSelection
	case errors.Is(err, localreview.ErrGitHandoffConflict):
		return localreview.ErrGitHandoffConflict
	case errors.Is(err, localreview.ErrGitHandoffTooLarge):
		return localreview.ErrGitHandoffTooLarge
	case errors.Is(err, localreview.ErrGitHandoffArtifact):
		return localreview.ErrGitHandoffArtifact
	case errors.Is(err, context.Canceled), errors.Is(err, context.DeadlineExceeded):
		return err
	default:
		return errWorkspaceGitHandoffScope
	}
}
