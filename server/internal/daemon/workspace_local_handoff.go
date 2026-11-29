package daemon

import (
	"context"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"strings"

	"github.com/multica-ai/multica/server/internal/daemon/workspacefiles"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

var (
	errWorkspaceLocalHandoffInvalid = errors.New("invalid local workspace copy command")
	errWorkspaceLocalHandoffScope   = errors.New("local workspace copy binding unavailable")
	errWorkspaceLocalHandoffLocked  = errors.New("another task is using a local workspace copy directory")
)

type workspaceLocalHandoff struct {
	source, destination workspaceReceiveScope
	sourceDirectory     *bool
	sourceRevision      string
	verifyFolder        bool
	attemptAtomicMove   bool
	recoverMove         bool
	proofName           string
}

type workspaceLocalHandoffRoots struct {
	source, destination string
}

func parseWorkspaceLocalHandoff(command protocol.LocalReviewCommand) (workspaceLocalHandoff, error) {
	if command.WorkspaceLocalHandoff == nil || command.Environment != nil || command.WorkspaceTransfer != nil ||
		command.WorkspaceTransferReceive != nil || command.WorkspaceReviewPeer != nil || command.FileOperation != nil ||
		command.ID == "" || len(command.ID) > 128 || strings.TrimSpace(command.ActorID) == "" ||
		strings.TrimSpace(command.FileID) == "" || command.WorkspaceID == "" {
		return workspaceLocalHandoff{}, errWorkspaceLocalHandoffInvalid
	}
	destination := command.WorkspaceLocalHandoff.Destination
	copy := workspaceLocalHandoff{
		sourceDirectory:   command.WorkspaceLocalHandoff.SourceDirectory,
		sourceRevision:    command.SnapshotID,
		verifyFolder:      command.WorkspaceLocalHandoff.VerifyFolder,
		attemptAtomicMove: command.WorkspaceLocalHandoff.AttemptAtomicMove,
		recoverMove:       command.Action == protocol.WorkspaceLocalHandoffRecoverMove,
		source: workspaceReceiveScope{
			workspace: command.WorkspaceID, runtime: command.RuntimeID, task: command.TaskID,
			resource: command.ProjectResourceID, kind: command.Scope, path: command.Path,
			root: command.DirectoryRoot, relative: command.RelativePath,
		},
		destination: workspaceReceiveScope{
			workspace: command.WorkspaceID, runtime: destination.RuntimeID, task: destination.TaskID,
			resource: destination.ProjectResourceID, kind: destination.Scope, path: destination.Path,
			root: destination.DirectoryRoot, relative: destination.RelativePath,
		},
	}
	if (copy.verifyFolder && (copy.sourceDirectory == nil || !*copy.sourceDirectory || copy.sourceRevision != "")) ||
		(copy.attemptAtomicMove && (copy.sourceDirectory == nil || command.CommandID == "" || len(command.CommandID) > 128)) ||
		(copy.recoverMove && !copy.attemptAtomicMove) {
		return workspaceLocalHandoff{}, errWorkspaceLocalHandoffInvalid
	}
	for _, scope := range []workspaceReceiveScope{copy.source, copy.destination} {
		if scope.runtime == "" || (scope.task == "") == (scope.resource == "") ||
			!filepath.IsAbs(scope.path) || filepath.Clean(scope.path) != scope.path ||
			!protocol.ValidWorkspaceOperationPath(scope.relative) {
			return workspaceLocalHandoff{}, errWorkspaceLocalHandoffInvalid
		}
		switch scope.kind {
		case "", "run", "directory":
		default:
			return workspaceLocalHandoff{}, errWorkspaceLocalHandoffInvalid
		}
	}
	if copy.attemptAtomicMove {
		copy.proofName = workspaceHandoffReceiptName("atomic-move", copy.source.receiptName(command.CommandID), copy.destination.receiptName(command.CommandID), command.FileID, command.SnapshotID)
	}
	return copy, nil
}

func (d *Daemon) runWorkspaceLocalHandoff(ctx context.Context, command protocol.LocalReviewCommand) protocol.LocalReviewResult {
	result := protocol.LocalReviewResult{ClaimToken: command.ClaimToken}
	if !d.environmentServiceOwner || !workspacefiles.SupportsHandoff() {
		result.Error = "local workspace copy requires a supported managed environment service"
		result.FileOperationRejected = true
		return result
	}
	copy, err := parseWorkspaceLocalHandoff(command)
	if err == nil {
		result.WorkspaceLocalHandoff, err = d.executeWorkspaceLocalHandoff(ctx, copy)
	}
	switch {
	case err == nil:
	case errors.Is(err, workspacefiles.ErrOperationUnconfirmed):
		result.Error = "local workspace copy could not be confirmed"
		result.EffectsUnknown = true
	case errors.Is(err, errWorkspaceLocalHandoffInvalid),
		errors.Is(err, errWorkspaceLocalHandoffScope), errors.Is(err, errWorkspaceLocalHandoffLocked):
		result.Error = err.Error()
		result.FileOperationRejected = true
	case errors.Is(err, os.ErrExist):
		result.Error = protocol.WorkspaceLocalHandoffDestinationConflict
		result.FileOperationRejected = true
	default:
		result.Error = "local workspace copy failed before publication"
		result.FileOperationRejected = true
	}
	return result
}

func (d *Daemon) executeWorkspaceLocalHandoff(ctx context.Context, copy workspaceLocalHandoff) (*protocol.WorkspaceLocalHandoffResult, error) {
	roots, err := d.workspaceLocalHandoffRoots(ctx, copy)
	if err != nil {
		return nil, err
	}
	sourcePath := filepath.Join(roots.source, filepath.FromSlash(copy.source.relative))
	destinationPath := filepath.Join(roots.destination, filepath.FromSlash(copy.destination.relative))
	if relative, err := filepath.Rel(sourcePath, destinationPath); err == nil && filepath.IsLocal(relative) {
		return nil, errWorkspaceLocalHandoffInvalid
	}
	release, ok := d.localPathLocks.guardReviewPaths([]string{roots.source, roots.destination})
	if !ok {
		return nil, errWorkspaceLocalHandoffLocked
	}
	defer release()
	source, err := openWorkspaceLocalHandoffRoot(roots.source)
	if err != nil {
		return nil, err
	}
	defer source.Close()
	destination, err := openWorkspaceLocalHandoffRoot(roots.destination)
	if err != nil {
		return nil, err
	}
	defer destination.Close()
	current, err := d.workspaceLocalHandoffRoots(ctx, copy)
	if err != nil || current != roots || !workspaceLocalHandoffRootStillNamed(source, roots.source) ||
		!workspaceLocalHandoffRootStillNamed(destination, roots.destination) {
		return nil, errWorkspaceLocalHandoffScope
	}
	request := workspacefiles.HandoffCopyRequest{
		Source:       workspacefiles.HandoffPath{Root: source, Path: copy.source.relative},
		Destination:  workspacefiles.HandoffPath{Root: destination, Path: copy.destination.relative},
		CheckSource:  copy.checkSource,
		VerifyFolder: copy.verifyFolder,
	}
	if copy.attemptAtomicMove {
		var proof workspacefiles.HandoffMoveProof
		if d.workspaceAtomicMoveProofs.read(copy.proofName, &proof) {
			if recovered, ok := workspacefiles.ConfirmHandoffMove(workspacefiles.HandoffMovePaths{Source: request.Source, Destination: request.Destination}, proof); ok {
				return &protocol.WorkspaceLocalHandoffResult{Bytes: recovered.Bytes, Directory: recovered.Directory, Moved: true}, nil
			}
			return nil, workspacefiles.ErrOperationUnconfirmed
		}
		if copy.recoverMove || !d.workspaceAtomicMoveProofs.absent(copy.proofName) {
			return nil, workspacefiles.ErrOperationUnconfirmed
		}
		moved, err := workspacefiles.MoveHandoffChecked(ctx, workspacefiles.HandoffMoveRequest{
			Source: request.Source, Destination: request.Destination, CheckSource: request.CheckSource,
			Record: func(proof workspacefiles.HandoffMoveProof) error {
				return d.workspaceAtomicMoveProofs.save(copy.proofName, proof)
			},
		})
		switch {
		case err == nil:
			return &protocol.WorkspaceLocalHandoffResult{Bytes: moved.Bytes, Directory: moved.Directory, Moved: true}, nil
		case !errors.Is(err, workspacefiles.ErrHandoffAtomicMoveUnavailable):
			return nil, err
		}
	}
	copied, err := workspacefiles.CopyHandoffChecked(ctx, request)
	if err != nil {
		return nil, err
	}
	result := &protocol.WorkspaceLocalHandoffResult{Bytes: copied.Bytes, Directory: copied.Directory}
	if !copied.Directory || copy.verifyFolder {
		result.SHA256 = hex.EncodeToString(copied.SHA256[:])
	}
	return result, nil
}

func (copy workspaceLocalHandoff) checkSource(file *os.File, info os.FileInfo) error {
	if copy.sourceDirectory != nil && *copy.sourceDirectory != info.IsDir() {
		return workspacefiles.ErrHandoffSourceChanged
	}
	if copy.sourceRevision != "" && (file == nil || workspaceFileContentRevision(file, info) != copy.sourceRevision) {
		return workspacefiles.ErrHandoffSourceChanged
	}
	return nil
}

func openWorkspaceLocalHandoffRoot(path string) (*os.Root, error) {
	root, err := os.OpenRoot(path)
	if err != nil {
		return nil, errWorkspaceLocalHandoffScope
	}
	if !workspaceLocalHandoffRootStillNamed(root, path) {
		root.Close()
		return nil, errWorkspaceLocalHandoffScope
	}
	return root, nil
}

func workspaceLocalHandoffRootStillNamed(root *os.Root, path string) bool {
	info, err := os.Lstat(path)
	if err != nil || !info.IsDir() {
		return false
	}
	opened, err := root.Stat(".")
	return err == nil && os.SameFile(info, opened)
}
