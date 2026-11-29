package workspacefiles

import (
	"context"
	"encoding/hex"
	"errors"
	"io"
	"path"

	"github.com/multica-ai/multica/server/pkg/protocol"
)

// VerifyHandoffFolder checks the canonical archive digest of a named folder.
func VerifyHandoffFolder(ctx context.Context, target HandoffPath, digest string) error {
	if !protocol.ValidWorkspaceFileSHA256(digest) {
		return ErrHandoffIntegrity
	}
	manifest, err := handoffFolderManifest(ctx, target)
	if err != nil {
		return err
	}
	return checkHandoffFolderDigest(manifest, digest)
}

func handoffFolderManifest(ctx context.Context, target HandoffPath) (HandoffFileManifest, error) {
	if !handoffAnchoredPublication || !protocol.ValidWorkspaceOperationPath(target.Path) {
		return HandoffFileManifest{}, ErrHandoffUnavailable
	}
	parent, err := openHandoffParent(target)
	if err != nil {
		return HandoffFileManifest{}, err
	}
	defer parent.Close()
	entry, manifest, err := digestHandoffNamedFolder(ctx, handoffVerifyEntry{parent: parent, name: path.Base(target.Path)})
	if err != nil {
		return HandoffFileManifest{}, err
	}
	defer entry.close()
	current, err := openHandoffParent(target)
	if err != nil {
		return HandoffFileManifest{}, errors.Join(ErrHandoffSourceChanged, err)
	}
	defer current.Close()
	if err := verifyHandoffRevision(handoffCopyEntry{source: current, name: path.Base(target.Path)}, entry.info); err != nil {
		return HandoffFileManifest{}, err
	}
	return manifest, nil
}

func verifyHandoffNamedFolder(ctx context.Context, target handoffVerifyEntry) (verifiedHandoffEntry, error) {
	entry, manifest, err := digestHandoffNamedFolder(ctx, target)
	if err != nil {
		return verifiedHandoffEntry{}, err
	}
	if err := checkHandoffFolderDigest(manifest, target.sha256); err != nil {
		return verifiedHandoffEntry{}, errors.Join(err, entry.close())
	}
	return entry, nil
}

func digestHandoffNamedFolder(ctx context.Context, target handoffVerifyEntry) (_ verifiedHandoffEntry, manifest HandoffFileManifest, err error) {
	before, err := target.parent.Lstat(target.name)
	if err != nil || !before.IsDir() {
		return verifiedHandoffEntry{}, manifest, errors.Join(ErrUnsupportedEntry, err)
	}
	held, err := openHandoffDirectory(target.parent, target.name)
	if err != nil {
		return verifiedHandoffEntry{}, manifest, err
	}
	defer func() {
		if err != nil {
			err = errors.Join(err, held.Close())
		}
	}()
	opened, err := held.Stat(".")
	if err != nil || !sameHandoffRevision(before, opened) {
		return verifiedHandoffEntry{}, manifest, errors.Join(ErrHandoffSourceChanged, err)
	}
	manifest, err = archiveHandoffTree(ctx, handoffArchiveEntry{parent: target.parent, leaf: target.name, name: "."}, before, nil, io.Discard)
	if err != nil {
		return verifiedHandoffEntry{}, manifest, err
	}
	return verifiedHandoffEntry{info: opened, close: held.Close}, manifest, nil
}

func checkHandoffFolderDigest(manifest HandoffFileManifest, expected string) error {
	if hex.EncodeToString(manifest.SHA256[:]) != expected {
		return ErrHandoffIntegrity
	}
	return nil
}
