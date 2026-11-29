package workspacefiles

import (
	"context"
	"errors"
	"os"
	"path"
	"path/filepath"
	"strings"

	"github.com/multica-ai/multica/server/pkg/protocol"
)

// IsHandoffStagingPath matches the private namespace in a native workspace path.
func IsHandoffStagingPath(relative string) bool {
	return protocol.IsWorkspaceHandoffStagingPath(filepath.ToSlash(relative))
}

// OpenWorkspaceFileParent holds a canonical file's parent without following
// replacement symlinks into a different directory.
func OpenWorkspaceFileParent(ctx context.Context, target HandoffPath) (*os.Root, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if !filepath.IsLocal(target.Path) || IsHandoffStagingPath(target.Path) {
		return nil, protocol.ErrInvalidWorkspaceFileOperation
	}
	return openHandoffParent(target)
}

func openHandoffStaging(parent *os.Root) (*os.Root, error) {
	if err := parent.Mkdir(protocol.WorkspaceHandoffMetadataDir, 0o700); err != nil && !errors.Is(err, os.ErrExist) {
		return nil, err
	}
	metadata, err := openHandoffDirectory(parent, protocol.WorkspaceHandoffMetadataDir)
	if err != nil {
		return nil, err
	}
	defer metadata.Close()
	if err := metadata.Mkdir(protocol.WorkspaceHandoffStagingDir, 0o700); err != nil && !errors.Is(err, os.ErrExist) {
		return nil, err
	}
	return openHandoffDirectory(metadata, protocol.WorkspaceHandoffStagingDir)
}

func openHandoffParent(target HandoffPath) (*os.Root, error) {
	parent, err := target.Root.OpenRoot(".")
	if err != nil || path.Dir(target.Path) == "." {
		return parent, err
	}
	for part := range strings.SplitSeq(path.Dir(target.Path), "/") {
		next, err := openHandoffDirectory(parent, part)
		if closeErr := parent.Close(); err != nil || closeErr != nil {
			if next != nil {
				closeErr = errors.Join(closeErr, next.Close())
			}
			return nil, errors.Join(err, closeErr)
		}
		parent = next
	}
	return parent, nil
}

func openHandoffDirectory(parent *os.Root, name string) (*os.Root, error) {
	before, err := parent.Lstat(name)
	if err != nil {
		return nil, err
	}
	if !before.IsDir() {
		return nil, ErrUnsupportedEntry
	}
	root, err := parent.OpenRoot(name)
	if err != nil {
		return nil, err
	}
	after, err := root.Stat(".")
	if err != nil || !os.SameFile(before, after) {
		return nil, errors.Join(ErrUnsupportedEntry, err, root.Close())
	}
	return root, nil
}
