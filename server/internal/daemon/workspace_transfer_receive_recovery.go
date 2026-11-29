package daemon

import (
	"context"
	"os"
	"time"

	"github.com/multica-ai/multica/server/internal/daemon/workspacefiles"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

type workspaceReceivePublication struct {
	Proof     workspacefiles.HandoffPublicationProof
	SHA256    string
	ExpiresAt time.Time
	Owner     string `json:"owner,omitempty"`
}

type workspaceReceiveStaging struct {
	Proof     workspacefiles.HandoffStagingProof
	ExpiresAt time.Time
	Owner     string `json:"owner,omitempty"`
}

type workspaceReceiveRecoveryMode uint8

const (
	workspaceReceiveRecoverOwner workspaceReceiveRecoveryMode = iota
	workspaceReceiveRecoverProof
	workspaceReceiveRecoverRestart
	workspaceReceiveRecoverBackground
)

func workspaceReceiveRecoveryFor(command *protocol.WorkspaceTransferReceiveCommand) workspaceReceiveRecoveryMode {
	if command.ReclaimAfterRestart {
		return workspaceReceiveRecoverRestart
	}
	if command.RecoverReceiptOnly {
		return workspaceReceiveRecoverProof
	}
	return workspaceReceiveRecoverOwner
}

func workspaceReceivePublicationName(receiptName string) string {
	return workspaceHandoffReceiptName("file-publication", receiptName)
}

func workspaceReceiveStagingName(receiptName string) string {
	return workspaceHandoffReceiptName("receive-staging", receiptName)
}

func (d *Daemon) recordWorkspaceReceiveStage(session *workspaceReceive, target workspaceReceiveTarget) error {
	if d.workspaceHandoffReceipts.root == "" {
		return nil
	}
	var proof workspacefiles.HandoffStagingProof
	var ok bool
	if target.folder != nil {
		proof, ok = target.folder.StagingProof()
	} else {
		proof, ok = target.stage.StagingProof()
	}
	if !ok {
		return nil
	}
	record := workspaceReceiveStaging{Proof: proof, ExpiresAt: session.receipt.ExpiresAt.Add(protocol.WorkspaceHandoffReceiptGrace), Owner: d.workspaceReceiveOwner}
	name := session.scope.receiptName(session.id)
	if d.workspaceReceiveJournal.staging.root == "" {
		return d.workspaceHandoffReceipts.save(workspaceReceiveStagingName(name), record)
	}
	return d.workspaceReceiveJournal.staging.save(name, workspaceReceiveStageRecord{
		workspaceReceiveStaging: record, SessionID: session.id, Binding: session.scope.journalBinding(),
	})
}

func (d *Daemon) workspaceReceivePreviousOwner(owner string) bool {
	return d.workspaceReceiveOwner != "" && protocol.ValidLocalReviewRoutingKey(owner) && owner != d.workspaceReceiveOwner
}

func (d *Daemon) readWorkspaceReceiveStage(name string, record *workspaceReceiveStaging) bool {
	journal := &d.workspaceReceiveJournal.staging
	if journal.read(name, record) {
		return true
	}
	return (journal.root == "" || journal.absent(name)) && d.workspaceHandoffReceipts.read(workspaceReceiveStagingName(name), record)
}

func (d *Daemon) readWorkspaceReceivePublication(name string, record *workspaceReceivePublication) (read, absent bool) {
	journal := &d.workspaceReceiveJournal.publication
	if journal.read(name, record) {
		return true, false
	}
	if journal.root != "" && !journal.absent(name) {
		return false, false
	}
	legacy := workspaceReceivePublicationName(name)
	read = d.workspaceHandoffReceipts.read(legacy, record)
	return read, !read && d.workspaceHandoffReceipts.absent(legacy)
}

func (d *Daemon) recoverWorkspaceReceive(ctx context.Context, scope workspaceReceiveScope, id string, mode workspaceReceiveRecoveryMode) *protocol.WorkspaceTransferReceiveResult {
	receiptOnly := mode != workspaceReceiveRecoverOwner
	background := mode == workspaceReceiveRecoverBackground
	name := scope.receiptName(id)
	var recovered protocol.WorkspaceTransferReceiveResult
	if !background && d.workspaceHandoffReceipts.read(name, &recovered) && recovered.SessionID == id && time.Now().Before(recovered.ExpiresAt) &&
		(!receiptOnly || recovered.State.IsProvenTerminal()) {
		return &recovered
	}
	var publication workspaceReceivePublication
	startedPublication, publicationAbsent := d.readWorkspaceReceivePublication(name, &publication)
	var staging workspaceReceiveStaging
	expires, owner := publication.ExpiresAt, publication.Owner
	if !startedPublication {
		if mode == workspaceReceiveRecoverProof {
			return nil
		}
		if !d.readWorkspaceReceiveStage(name, &staging) {
			return nil
		}
		// An unreadable publication record cannot prove that publication never started.
		if !publicationAbsent {
			return nil
		}
		expires, owner = staging.ExpiresAt, staging.Owner
	}
	// Receipt storage is private to the environment scope, whose owner lock
	// admits only one service at a time. Only a different owner proves exit.
	reclaim := !receiptOnly || ((mode == workspaceReceiveRecoverRestart || background) && d.workspaceReceivePreviousOwner(owner))
	if (!startedPublication && !reclaim) || (!background && !time.Now().Before(expires)) || (background && !reclaim) {
		return nil
	}
	path, err := d.workspaceReceivePath(ctx, scope)
	if err != nil {
		return nil
	}
	root, err := os.OpenRoot(path)
	if err != nil {
		return nil
	}
	defer root.Close()
	info, err := root.Stat(".")
	if err != nil || d.localPathLocks == nil {
		return nil
	}
	release, available := d.localPathLocks.guardReviewPaths([]string{path})
	if !available {
		if receiptOnly {
			return nil
		}
		return &protocol.WorkspaceTransferReceiveResult{SessionID: id, State: protocol.WorkspaceTransferReceiving, ExpiresAt: expires}
	}
	defer release()
	// Another observer can finish recovery while this caller resolves the bound root.
	if !background && d.workspaceHandoffReceipts.read(name, &recovered) && recovered.SessionID == id && time.Now().Before(recovered.ExpiresAt) &&
		(!receiptOnly || recovered.State.IsProvenTerminal()) {
		return &recovered
	}
	if ctx.Err() != nil || !d.workspaceReceiveTargetStillBound(ctx, scope, path, info) {
		return nil
	}
	destination := workspacefiles.HandoffPath{Root: root, Path: scope.relative}
	stageProof := staging.Proof
	if startedPublication {
		stageProof = workspacefiles.HandoffStagingProof{Parent: publication.Proof.Parent, Stage: publication.Proof.Stage, StageIdentity: publication.Proof.StageIdentity}
	}
	recovered = protocol.WorkspaceTransferReceiveResult{SessionID: id, ExpiresAt: expires}
	retireStage := false
	switch {
	case workspacefiles.ConfirmHandoffPublication(destination, publication.Proof):
		recovered.State, recovered.SHA256 = protocol.WorkspaceTransferReceivePublished, publication.SHA256
		retireStage = reclaim && workspacefiles.DiscardEmptyHandoffStage(destination, stageProof)
	case !reclaim:
		return nil
	case workspacefiles.DiscardInterruptedHandoff(destination, publication.Proof):
		recovered.State, recovered.Error = protocol.WorkspaceTransferReceiveFailed, "workspace transfer interrupted before publication"
		retireStage = true
	case !startedPublication && (workspacefiles.DiscardUnpublishedHandoffStage(destination, staging.Proof) ||
		workspacefiles.DiscardEmptyHandoffStage(destination, staging.Proof)):
		recovered.State, recovered.Error = protocol.WorkspaceTransferReceiveFailed, "workspace transfer interrupted before publication"
		retireStage = true
	default:
		if background && workspacefiles.DiscardEmptyHandoffStage(destination, stageProof) {
			d.workspaceReceiveJournal.forgetStage(name)
		}
		return nil
	}
	if reclaim && time.Now().Before(expires) {
		d.persistWorkspaceHandoffReceipt(name, recovered)
	}
	if retireStage {
		d.workspaceReceiveJournal.forgetStage(name)
	}
	return &recovered
}
