package daemon

import (
	"context"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"sync/atomic"
	"time"

	"github.com/multica-ai/multica/server/internal/daemon/workspacefiles"
	"github.com/multica-ai/multica/server/internal/workspacetransfer"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

var (
	errWorkspaceReceiveTarget = errors.New("could not stage the workspace transfer destination")
	errWorkspaceReceiveLocked = errors.New("another task is using the workspace transfer destination")
)

func workspaceReceiveStageError(err error) error {
	if errors.Is(err, os.ErrExist) {
		return errors.New(protocol.WorkspaceTransferDestinationExists)
	}
	return errWorkspaceReceiveTarget
}

type workspaceReceiveTarget struct {
	path    string
	info    os.FileInfo
	root    *os.Root
	stage   *workspacefiles.StagedHandoff
	folder  *workspacefiles.HandoffFolderTarget
	archive *os.File
}

func (d *Daemon) prepareWorkspaceReceiveTarget(ctx context.Context, input workspaceReceiveOffer) (workspaceReceiveTarget, error) {
	path, err := d.workspaceReceivePath(ctx, input.scope)
	if err != nil {
		return workspaceReceiveTarget{}, err
	}
	info, err := os.Lstat(path)
	if err != nil || !info.IsDir() {
		return workspaceReceiveTarget{}, errWorkspaceReceiveScope
	}
	root, err := os.OpenRoot(path)
	if err != nil {
		return workspaceReceiveTarget{}, errWorkspaceReceiveScope
	}
	opened, err := root.Stat(".")
	if err != nil || !os.SameFile(info, opened) {
		root.Close()
		return workspaceReceiveTarget{}, errWorkspaceReceiveScope
	}
	destination := workspacefiles.HandoffPath{Root: root, Path: input.scope.relative}
	manifest := workspacefiles.HandoffFileManifest{Bytes: input.manifest.Size, SHA256: input.manifest.SHA256}
	if input.scope.folder {
		if !d.workspaceFolderHandoffPathAllowed(path, input.scope.relative, false) {
			root.Close()
			return workspaceReceiveTarget{}, errWorkspaceReceiveScope
		}
		folder, err := workspacefiles.PrepareHandoffFolder(ctx, destination, manifest)
		if err != nil {
			root.Close()
			return workspaceReceiveTarget{}, workspaceReceiveStageError(err)
		}
		archive, err := openWorkspaceFolderReceiveArchive(path)
		if err != nil {
			folder.Close()
			root.Close()
			return workspaceReceiveTarget{}, errWorkspaceReceiveTarget
		}
		return workspaceReceiveTarget{path: path, info: info, root: root, folder: folder, archive: archive}, nil
	}
	stage, err := workspacefiles.OpenHandoffFile(ctx, destination, manifest)
	if err != nil {
		root.Close()
		return workspaceReceiveTarget{}, workspaceReceiveStageError(err)
	}
	return workspaceReceiveTarget{path: path, info: info, root: root, stage: stage}, nil
}

func (t workspaceReceiveTarget) close() error {
	var err error
	if t.stage != nil {
		err = t.stage.Close()
	}
	if t.folder != nil {
		err = errors.Join(err, t.folder.Close(), t.archive.Close())
	}
	return errors.Join(err, t.root.Close())
}

type workspaceReceiveStream struct {
	peer     *workspacetransfer.Receiver
	target   workspaceReceiveTarget
	manifest workspacetransfer.Manifest
	windowed bool
}

type workspaceReceiveWriter struct {
	io.Writer
	received *atomic.Int64
}

func (w workspaceReceiveWriter) Write(data []byte) (int, error) {
	n, err := w.Writer.Write(data)
	w.received.Add(int64(n))
	return n, err
}

func (d *Daemon) receiveWorkspaceFile(ctx context.Context, session *workspaceReceive, stream workspaceReceiveStream) {
	var writer io.Writer = stream.target.stage
	if stream.target.folder != nil {
		writer = stream.target.archive
	}
	receive := stream.peer.Receive
	if stream.windowed {
		receive = stream.peer.ReceiveWindowed
	}
	err := receive(ctx, workspacetransfer.Destination{
		Manifest: stream.manifest, Writer: workspaceReceiveWriter{Writer: writer, received: &session.receivedBytes},
	})
	attemptedPublication := err == nil
	if err == nil && stream.target.folder != nil {
		if _, err = stream.target.archive.Seek(0, io.SeekStart); err == nil {
			stream.target.stage, err = stream.target.folder.Stage(ctx, stream.target.archive)
		}
	}

	session.mu.Lock()
	if err == nil {
		err = d.publishWorkspaceReceive(ctx, session, stream)
	}
	cleanupErr := stream.target.close()
	switch {
	case errors.Is(err, workspacefiles.ErrOperationUnconfirmed):
		session.receipt.State = protocol.WorkspaceTransferReceiveUnknown
		session.receipt.Error = "workspace transfer publication could not be confirmed"
	case err == nil:
		session.receipt.State = protocol.WorkspaceTransferReceivePublished
		if session.scope.folder {
			session.receipt.SHA256 = hex.EncodeToString(stream.manifest.SHA256[:])
		}
	case errors.Is(err, context.Canceled) && cleanupErr == nil:
		session.receipt.State = protocol.WorkspaceTransferReceiveCanceled
	case cleanupErr != nil:
		session.receipt.State = protocol.WorkspaceTransferReceiveFailed
		session.receipt.Error = "workspace transfer staging cleanup failed"
	case errors.Is(err, os.ErrExist):
		session.receipt.State = protocol.WorkspaceTransferReceiveFailed
		session.receipt.Error = protocol.WorkspaceTransferDestinationExists
	default:
		session.receipt.State = protocol.WorkspaceTransferReceiveFailed
		session.receipt.Error = "workspace transfer failed before publication"
	}
	retireAt := time.Now().Add(protocol.WorkspaceHandoffReceiptGrace).UTC()
	if recoveryEnd := session.receipt.ExpiresAt.Add(protocol.WorkspaceHandoffReceiptGrace); recoveryEnd.After(retireAt) {
		retireAt = recoveryEnd
	}
	session.receipt.ExpiresAt = retireAt
	name := session.scope.receiptName(session.id)
	d.persistWorkspaceHandoffReceipt(name, session.receipt)
	if cleanupErr == nil && (!attemptedPublication || err == nil) {
		d.workspaceReceiveJournal.forgetStage(name)
	}
	session.mu.Unlock()
	session.cancel()
	// The terminal receipt reflects disk state, independent of outstanding ICE transactions.
	close(session.done)
	stream.peer.Close()
	d.workspaceReceives.release(session, retireAt)
}

func (d *Daemon) publishWorkspaceReceive(ctx context.Context, session *workspaceReceive, stream workspaceReceiveStream) error {
	scope, target := session.scope, stream.target
	if err := ctx.Err(); err != nil {
		return err
	}
	release, available := d.localPathLocks.guardReviewPaths([]string{target.path})
	if !available {
		return errWorkspaceReceiveLocked
	}
	defer release()
	if !d.workspaceReceiveTargetStillBound(ctx, scope, target.path, target.info) {
		return errWorkspaceReceiveScope
	}
	var record func(workspacefiles.HandoffPublicationProof) error
	if d.workspaceHandoffReceipts.root != "" {
		name := workspaceReceivePublicationName(scope.receiptName(session.id))
		receipts := &d.workspaceHandoffReceipts
		if d.workspaceReceiveJournal.publication.root != "" {
			name, receipts = scope.receiptName(session.id), &d.workspaceReceiveJournal.publication
		}
		expiresAt := session.receipt.ExpiresAt.Add(protocol.WorkspaceHandoffReceiptGrace)
		var digest string
		if scope.folder {
			digest = hex.EncodeToString(stream.manifest.SHA256[:])
		}
		record = func(proof workspacefiles.HandoffPublicationProof) error {
			return receipts.save(name, workspaceReceivePublication{
				Proof: proof, SHA256: digest, ExpiresAt: expiresAt, Owner: d.workspaceReceiveOwner,
			})
		}
	}
	_, err := target.stage.PublishWithProof(ctx, record)
	return err
}

func (d *Daemon) workspaceReceiveTargetStillBound(ctx context.Context, scope workspaceReceiveScope, path string, opened os.FileInfo) bool {
	resolved, err := d.workspaceReceivePath(ctx, scope)
	if err != nil || resolved != path {
		return false
	}
	current, err := os.Lstat(path)
	return err == nil && os.SameFile(opened, current) && d.environmentRuntimeOwnedHere(scope.runtimeScope())
}
