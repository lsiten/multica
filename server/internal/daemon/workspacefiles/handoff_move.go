package workspacefiles

import (
	"context"
	"errors"
	"io"
	"math"
	"os"
	"path"
	"syscall"

	"github.com/multica-ai/multica/server/internal/daemon/execenv"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

// ErrHandoffAtomicMoveUnavailable means no rename was performed and copying is safe to try.
var ErrHandoffAtomicMoveUnavailable = errors.New("atomic workspace handoff move is unavailable")

type HandoffMoveRequest struct {
	Source, Destination HandoffPath
	CheckSource         func(*os.File, os.FileInfo) error
	Record              func(HandoffMoveProof) error
}

// MoveHandoffChecked moves an entry between authorized roots without replacing
// an existing target or reading file contents. The caller holds both mutation locks.
func MoveHandoffChecked(ctx context.Context, request HandoffMoveRequest) (HandoffResult, error) {
	var result HandoffResult
	if !SupportsHandoff() {
		return result, ErrHandoffAtomicMoveUnavailable
	}
	if !protocol.ValidWorkspaceOperationPath(request.Source.Path) || !protocol.ValidWorkspaceOperationPath(request.Destination.Path) {
		return result, protocol.ErrInvalidWorkspaceFileOperation
	}
	if err := ctx.Err(); err != nil {
		return result, err
	}
	source, err := openHandoffParent(request.Source)
	if err != nil {
		return result, err
	}
	defer source.Close()
	destination, err := openHandoffParent(request.Destination)
	if err != nil {
		return result, err
	}
	defer destination.Close()
	from, to := path.Base(request.Source.Path), path.Base(request.Destination.Path)
	info, err := regularEntry(source, from)
	if err != nil {
		return result, err
	}
	destinationInfo, err := destination.Stat(".")
	if err != nil {
		return result, err
	}
	if !SameWorkspaceFileDevice(info, destinationInfo) {
		return result, ErrHandoffAtomicMoveUnavailable
	}
	if request.CheckSource != nil {
		var file *os.File
		if !info.IsDir() {
			file, err = source.OpenFile(from, os.O_RDONLY|handoffSourceOpenFlags, 0)
			if err != nil {
				return result, errors.Join(ErrHandoffSourceChanged, err)
			}
			defer file.Close()
			opened, err := file.Stat()
			if err != nil || !sameHandoffRevision(info, opened) {
				return result, errors.Join(ErrHandoffSourceChanged, err)
			}
		}
		if err := request.CheckSource(file, info); err != nil {
			return result, err
		}
	}
	tree := handoffMoveTree{device: info}
	if err := tree.inspect(ctx, handoffCopyEntry{source: source, name: from, target: request.Destination.Path}, info); err != nil {
		return result, err
	}
	if err := verifyHandoffRevision(handoffCopyEntry{source: source, name: from}, info); err != nil {
		return result, err
	}
	if request.Record != nil {
		proof, err := prepareHandoffMoveProof(source, destination, from, to, tree.bytes)
		if err != nil {
			return result, err
		}
		if err := request.Record(proof); err != nil {
			return result, err
		}
		if err := verifyHandoffRevision(handoffCopyEntry{source: source, name: from}, info); err != nil {
			return result, err
		}
	}
	for _, binding := range []struct {
		path   HandoffPath
		parent *os.Root
	}{{request.Source, source}, {request.Destination, destination}} {
		if err := verifyHandoffMoveParent(binding.path, binding.parent); err != nil {
			return result, err
		}
	}
	if err := ctx.Err(); err != nil {
		return result, err
	}
	move := execenv.RootEntryMove{Source: source, SourceName: from, Destination: destination, TargetName: to}
	if err := execenv.MoveRootEntryNoReplace(move); err != nil {
		if errors.Is(err, syscall.EXDEV) || errors.Is(err, syscall.ENOTSUP) ||
			errors.Is(err, syscall.EOPNOTSUPP) || errors.Is(err, syscall.ENOSYS) {
			return result, errors.Join(ErrHandoffAtomicMoveUnavailable, err)
		}
		return result, err
	}
	moved, err := destination.Lstat(to)
	if err != nil || !os.SameFile(info, moved) {
		return result, errors.Join(ErrOperationUnconfirmed, err)
	}
	if err := errors.Join(syncHandoffDirectory(source), syncHandoffDirectory(destination)); err != nil {
		return result, errors.Join(ErrOperationUnconfirmed, err)
	}
	return HandoffResult{Directory: info.IsDir(), Bytes: tree.bytes}, nil
}

func verifyHandoffMoveParent(target HandoffPath, held *os.Root) error {
	current, err := openHandoffParent(target)
	if err != nil {
		return err
	}
	defer current.Close()
	before, beforeErr := held.Stat(".")
	after, afterErr := current.Stat(".")
	if beforeErr != nil || afterErr != nil || !os.SameFile(before, after) {
		return errors.Join(ErrUnsupportedEntry, beforeErr, afterErr)
	}
	return nil
}

type handoffMoveTree struct {
	device  os.FileInfo
	entries int
	bytes   int64
}

func (tree *handoffMoveTree) inspect(ctx context.Context, entry handoffCopyEntry, info os.FileInfo) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if tree.entries == maxHandoffEntries || entry.depth > maxHandoffDepth {
		return ErrHandoffTreeLimit
	}
	tree.entries++
	if !SameWorkspaceFileDevice(info, tree.device) {
		return ErrUnsupportedEntry
	}
	if !info.IsDir() {
		if info.Size() > math.MaxInt64-tree.bytes {
			return ErrHandoffTreeLimit
		}
		tree.bytes += info.Size()
		return nil
	}
	root, err := openHandoffDirectory(entry.source, entry.name)
	if err != nil {
		return err
	}
	defer root.Close()
	dir, err := root.Open(".")
	if err != nil {
		return err
	}
	defer dir.Close()
	opened, err := dir.Stat()
	if err != nil || !sameHandoffRevision(info, opened) {
		return errors.Join(ErrHandoffSourceChanged, err)
	}
	for {
		names, readErr := dir.Readdirnames(128)
		for _, name := range names {
			target := path.Join(entry.target, name)
			if !protocol.ValidWorkspaceOperationPath(name) || !protocol.ValidWorkspaceOperationPath(target) {
				return ErrUnsupportedEntry
			}
			child, err := regularEntry(root, name)
			if err != nil {
				return err
			}
			if err := tree.inspect(ctx, handoffCopyEntry{source: root, name: name, target: target, depth: entry.depth + 1}, child); err != nil {
				return err
			}
		}
		if errors.Is(readErr, io.EOF) {
			return verifyHandoffRevision(entry, info)
		}
		if readErr != nil {
			return readErr
		}
	}
}
