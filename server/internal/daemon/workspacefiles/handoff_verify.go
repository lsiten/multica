package workspacefiles

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path"

	"github.com/multica-ai/multica/server/internal/daemon/execenv"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

// VerifyHandoffFile checks a named regular file under an authorized root.
func VerifyHandoffFile(ctx context.Context, target HandoffPath, sha256 string) error {
	if !handoffAnchoredPublication || !protocol.ValidWorkspaceOperationPath(target.Path) || !protocol.ValidWorkspaceFileSHA256(sha256) {
		return ErrHandoffUnavailable
	}
	parent, err := openHandoffParent(target)
	if err != nil {
		return err
	}
	defer parent.Close()
	verified, err := verifyHandoffNamedFile(ctx, handoffVerifyEntry{parent: parent, name: path.Base(target.Path), sha256: sha256})
	if err != nil {
		return err
	}
	return verified.close()
}

type handoffVerifyEntry struct {
	parent       *os.Root
	name, sha256 string
}

type verifiedHandoffEntry struct {
	close func() error
	info  os.FileInfo
}

func verifyHandoffNamedFile(ctx context.Context, target handoffVerifyEntry) (_ verifiedHandoffEntry, err error) {
	if err := ctx.Err(); err != nil {
		return verifiedHandoffEntry{}, err
	}
	before, err := target.parent.Lstat(target.name)
	if err != nil || !before.Mode().IsRegular() {
		return verifiedHandoffEntry{}, errors.Join(ErrUnsupportedEntry, err)
	}
	file, err := target.parent.OpenFile(target.name, os.O_RDONLY|handoffSourceOpenFlags, 0)
	if err != nil {
		return verifiedHandoffEntry{}, err
	}
	defer func() {
		if err != nil {
			err = errors.Join(err, file.Close())
		}
	}()
	opened, err := file.Stat()
	if err != nil || !sameHandoffRevision(before, opened) {
		return verifiedHandoffEntry{}, errors.Join(ErrHandoffSourceChanged, err)
	}
	digest := sha256.New()
	reader := handoffContextReader{ctx: ctx, reader: file}
	if _, err := io.CopyN(digest, reader, opened.Size()); err != nil {
		return verifiedHandoffEntry{}, err
	}
	if err := ctx.Err(); err != nil {
		return verifiedHandoffEntry{}, err
	}
	if hex.EncodeToString(digest.Sum(nil)) != target.sha256 {
		return verifiedHandoffEntry{}, ErrHandoffIntegrity
	}
	current, err := target.parent.Lstat(target.name)
	if err != nil || !sameHandoffRevision(opened, current) {
		return verifiedHandoffEntry{}, errors.Join(ErrHandoffSourceChanged, err)
	}
	return verifiedHandoffEntry{close: file.Close, info: opened}, nil
}

func trashVerifiedHandoff(ctx context.Context, root *os.Root, execution execution) error {
	if !handoffAnchoredPublication {
		return ErrHandoffUnavailable
	}
	operation := execution.request.Operation
	parent, err := openHandoffParent(HandoffPath{Root: root, Path: operation.Path})
	if err != nil {
		return err
	}
	defer parent.Close()
	source := handoffVerifyEntry{parent: parent, name: path.Base(operation.Path), sha256: operation.ExpectedSHA256}
	verify := verifyHandoffNamedFile
	if operation.ExpectedDirectory {
		verify = verifyHandoffNamedFolder
	}
	before, err := verify(ctx, source)
	if err != nil {
		return err
	}
	defer before.close()
	if err := ctx.Err(); err != nil {
		return err
	}
	if operation.ExpectedDirectory {
		current, err := openHandoffParent(HandoffPath{Root: root, Path: operation.Path})
		if err != nil {
			return errors.Join(ErrHandoffSourceChanged, err)
		}
		defer current.Close()
		opened, openedErr := parent.Stat(".")
		named, namedErr := current.Stat(".")
		if openedErr != nil || namedErr != nil || !os.SameFile(opened, named) {
			return errors.Join(ErrHandoffSourceChanged, openedErr, namedErr)
		}
	}
	payload := execution.key + ".payload"
	toTrash := execenv.RootEntryMove{Source: parent, SourceName: source.name, Destination: execution.records, TargetName: payload}
	if err := execenv.MoveRootEntryNoReplace(toTrash); err != nil {
		return err
	}
	// Verify what was actually moved across the path boundary. If the name
	// changed after opening it, move the recoverable entry back without replacing
	// anything concurrently created at the original path.
	moved, verifyErr := verify(ctx, handoffVerifyEntry{parent: execution.records, name: payload, sha256: source.sha256})
	if verifyErr == nil {
		defer moved.close()
	}
	if verifyErr != nil || !os.SameFile(before.info, moved.info) {
		rollback := execenv.RootEntryMove{Source: execution.records, SourceName: payload, Destination: parent, TargetName: source.name}
		if err := execenv.MoveRootEntryNoReplace(rollback); err != nil {
			return errors.Join(ErrOperationUnconfirmed, verifyErr, err)
		}
		if err := errors.Join(syncHandoffDirectory(parent), syncHandoffDirectory(execution.records)); err != nil {
			return errors.Join(ErrOperationUnconfirmed, verifyErr, err)
		}
		return errors.Join(ErrHandoffSourceChanged, verifyErr)
	}
	if err := errors.Join(syncHandoffDirectory(parent), syncHandoffDirectory(execution.records)); err != nil {
		return errors.Join(ErrOperationUnconfirmed, err)
	}
	return nil
}
