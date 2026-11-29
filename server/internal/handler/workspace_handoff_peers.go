package handler

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

const (
	workspaceHandoffControlTTL      = 12 * time.Second
	workspaceHandoffOwnerControlTTL = 6 * time.Second
	workspaceHandoffSetupFailed     = "workspace_handoff_setup_failed"
	workspaceHandoffNameOccupied    = "workspace_handoff_destination_exists"
)

type workspaceHandoffSetup struct {
	sides       workspaceHandoffSides
	ice         protocol.MirrorICEConfig
	checkAccess func(context.Context, db.WorkspaceHandoff) bool
	windowed    bool
}

func (h *Handler) runWorkspaceHandoffCommand(ctx context.Context, command protocol.LocalReviewCommand) (protocol.LocalReviewResult, error) {
	exchange, err := h.enqueueLocalReview(ctx, command)
	if err != nil {
		return protocol.LocalReviewResult{}, err
	}
	return h.localReviewRelay.wait(ctx, exchange)
}

func (h *Handler) runWorkspaceHandoffOwnerCommand(ctx context.Context, command protocol.LocalReviewCommand) (protocol.LocalReviewResult, error) {
	if command.RelayInstance() == "" {
		return h.runWorkspaceHandoffCommand(ctx, command)
	}
	owner, stop := context.WithTimeout(ctx, workspaceHandoffOwnerControlTTL)
	defer stop()
	return h.runWorkspaceHandoffCommand(owner, command)
}

func (h *Handler) startWorkspaceHandoffPeers(ctx context.Context, row db.WorkspaceHandoff, setup workspaceHandoffSetup) (db.WorkspaceHandoff, error) {
	source := setup.sides.source.command(row, setup.sides.source.peerAction(protocol.WorkspaceTransferOffer, protocol.WorkspaceFolderHandoffOffer))
	source.WorkspaceTransfer = &protocol.WorkspaceTransferCommand{ICE: &setup.ice, Windowed: setup.windowed, RequireClaimantInstance: setup.sides.source.fileClaimAffinity}
	result, err := h.runWorkspaceHandoffCommand(ctx, source)
	offer := result.WorkspaceTransfer
	if offer != nil && len(offer.SessionID) <= maxWorkspaceDownloadSessionIDBytes {
		row.SourceSession = offer.SessionID
	}
	if err != nil || result.Error != "" || !validWorkspaceDownloadOffer(offer) || offer.Resume != nil || !offer.ExpiresAt.After(time.Now()) || (offer.Windowed && !setup.windowed) ||
		(source.WorkspaceTransfer.RequireClaimantInstance && protocol.WorkspaceDownloadSessionInstance(row.SourceSession) == "") {
		return h.failWorkspaceHandoffSetup(ctx, row, setup.sides, workspaceHandoffSetupFailed)
	}
	if setup.sides.source.sourceIsDirectory() &&
		(!protocol.ValidWorkspaceFolderHandoffArchiveSize(offer.Size) || !protocol.ValidWorkspaceFileSHA256(offer.SHA256)) {
		return h.failWorkspaceHandoffSetup(ctx, row, setup.sides, workspaceHandoffSetupFailed)
	}
	setup.sides.destination.TransferSHA256 = offer.SHA256

	target := setup.sides.destination.command(row, setup.sides.source.peerAction(protocol.WorkspaceTransferReceiveOffer, protocol.WorkspaceFolderHandoffReceiveOffer))
	target.WorkspaceTransferReceive = &protocol.WorkspaceTransferReceiveCommand{
		SDP: &offer.SDP, ICE: &setup.ice, Size: &offer.Size, SHA256: offer.SHA256, Windowed: offer.Windowed,
		RequireClaimantInstance: setup.sides.destination.fileClaimAffinity,
	}
	result, err = h.runWorkspaceHandoffCommand(ctx, target)
	answer := result.WorkspaceTransferReceive
	if answer != nil && len(answer.SessionID) <= maxWorkspaceDownloadSessionIDBytes {
		row.DestinationSession = answer.SessionID
	}
	if err != nil || result.Error != "" || !validWorkspaceHandoffAnswer(answer) || !offer.ExpiresAt.After(time.Now()) || answer.Windowed != offer.Windowed ||
		(target.WorkspaceTransferReceive.RequireClaimantInstance && protocol.WorkspaceDownloadSessionInstance(row.DestinationSession) == "") {
		code := workspaceHandoffSetupFailed
		if err == nil && result.Error == protocol.WorkspaceTransferDestinationExists {
			code = workspaceHandoffNameOccupied
		}
		return h.failWorkspaceHandoffSetup(ctx, row, setup.sides, code)
	}
	if _, err := h.Queries.GetMemberByUserAndWorkspace(ctx, db.GetMemberByUserAndWorkspaceParams{UserID: row.ActorID, WorkspaceID: row.WorkspaceID}); err != nil {
		return h.failWorkspaceHandoffSetup(ctx, row, setup.sides, workspaceHandoffSetupFailed)
	}
	if !setup.checkAccess(ctx, row) {
		return h.failWorkspaceHandoffSetup(ctx, row, setup.sides, workspaceHandoffSetupFailed)
	}
	bound, err := h.Queries.BindWorkspaceFileHandoffSessions(ctx, db.BindWorkspaceFileHandoffSessionsParams{
		WorkspaceID: row.WorkspaceID, ActorID: row.ActorID, ID: row.ID,
		SourceSession: row.SourceSession, DestinationSession: row.DestinationSession, ExpiresAt: handoffDeadline(answer.ExpiresAt),
		Sha256: offer.SHA256,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return h.failWorkspaceHandoffSetup(ctx, row, setup.sides, workspaceHandoffSetupFailed)
	}
	if err != nil {
		cleanup, stop := context.WithTimeout(context.WithoutCancel(ctx), workspaceHandoffControlTTL)
		defer stop()
		h.cancelWorkspaceHandoffPeers(cleanup, row, setup.sides)
		return db.WorkspaceHandoff{}, err
	}

	source.Action = setup.sides.source.peerAction(protocol.WorkspaceTransferAnswer, protocol.WorkspaceFolderHandoffAnswer)
	source.WorkspaceTransfer = &protocol.WorkspaceTransferCommand{SessionID: row.SourceSession, SDP: answer.SDP}
	result, err = h.runWorkspaceHandoffCommand(ctx, source)
	if err != nil || result.Error != "" {
		// Delivery of an answer is ambiguous on timeout. Settle from the
		// target's cancel receipt instead of assuming that nothing arrived.
		cleanup, stop := context.WithTimeout(context.WithoutCancel(ctx), workspaceHandoffControlTTL)
		defer stop()
		return h.syncWorkspaceHandoff(cleanup, bound, workspaceHandoffSync{sides: setup.sides, cancel: true})
	}
	return bound, nil
}

func validWorkspaceHandoffAnswer(answer *protocol.WorkspaceTransferReceiveResult) bool {
	return answer != nil && answer.State == protocol.WorkspaceTransferReceiving && answer.SessionID != "" &&
		len(answer.SessionID) <= maxWorkspaceDownloadSessionIDBytes && answer.Error == "" && answer.ExpiresAt.After(time.Now()) &&
		answer.SDP != nil && answer.SDP.Type == "answer" && len(answer.SDP.SDP) <= protocol.MaxWorkspaceTransferSDPBytes && answer.SDP.Validate("answer") == nil
}

func (h *Handler) failWorkspaceHandoffSetup(ctx context.Context, row db.WorkspaceHandoff, sides workspaceHandoffSides, code string) (db.WorkspaceHandoff, error) {
	cleanup, stop := context.WithTimeout(context.WithoutCancel(ctx), workspaceHandoffControlTTL)
	defer stop()
	h.cancelWorkspaceHandoffPeers(cleanup, row, sides)
	settle, release := context.WithTimeout(context.WithoutCancel(ctx), time.Second)
	defer release()
	return h.settleWorkspaceHandoff(settle, row, workspaceHandoffOutcome{state: workspaceHandoffFailed, code: code})
}

func (h *Handler) cancelWorkspaceHandoffPeers(ctx context.Context, row db.WorkspaceHandoff, sides workspaceHandoffSides) {
	// Neither cleanup depends on the other runtime's availability.
	done := make(chan struct{})
	go func() {
		defer close(done)
		h.cancelWorkspaceHandoffSource(ctx, row, sides.source)
	}()
	if row.DestinationSession != "" {
		command := sides.destination.command(row, sides.source.peerAction(protocol.WorkspaceTransferReceiveCancel, protocol.WorkspaceFolderHandoffReceiveCancel))
		command.WorkspaceTransferReceive = &protocol.WorkspaceTransferReceiveCommand{SessionID: row.DestinationSession}
		h.runWorkspaceHandoffCommand(ctx, command)
	}
	<-done
}

func (h *Handler) cancelWorkspaceHandoffSource(ctx context.Context, row db.WorkspaceHandoff, source workspaceHandoffBinding) {
	if row.SourceSession != "" {
		command := source.command(row, source.peerAction(protocol.WorkspaceTransferCancel, protocol.WorkspaceFolderHandoffCancel))
		command.WorkspaceTransfer = &protocol.WorkspaceTransferCommand{SessionID: row.SourceSession}
		h.runWorkspaceHandoffCommand(ctx, command)
	}
}

type workspaceHandoffSync struct {
	sides    workspaceHandoffSides
	cancel   bool
	progress *protocol.WorkspaceTransferProgress
}

func (input workspaceHandoffSync) readProgress(progress *protocol.WorkspaceTransferProgress) {
	if input.progress != nil && !input.cancel && progress != nil {
		*input.progress = *progress
	}
}

func (h *Handler) syncWorkspaceHandoff(ctx context.Context, row db.WorkspaceHandoff, input workspaceHandoffSync) (db.WorkspaceHandoff, error) {
	switch row.State {
	case workspaceHandoffStarting:
		if input.cancel {
			updated, err := h.settleWorkspaceHandoff(ctx, row, workspaceHandoffOutcome{state: workspaceHandoffCanceled})
			if err == nil && updated.State == workspaceHandoffReceiving {
				return h.refreshWorkspaceHandoffReceipt(ctx, updated, input)
			}
			return updated, err
		}
		if !row.ExpiresAt.Time.After(time.Now()) {
			return h.settleWorkspaceHandoff(ctx, row, workspaceHandoffOutcome{state: workspaceHandoffFailed, code: "workspace_handoff_setup_expired"})
		}
		return row, nil
	case workspaceHandoffReceiving:
		return h.refreshWorkspaceHandoffReceipt(ctx, row, input)
	case workspaceHandoffCopied, workspaceHandoffFailed, workspaceHandoffCanceled, workspaceHandoffUnknown:
		return row, nil
	default:
		return db.WorkspaceHandoff{}, errors.New("invalid workspace handoff state")
	}
}

func (h *Handler) refreshWorkspaceHandoffReceipt(ctx context.Context, row db.WorkspaceHandoff, input workspaceHandoffSync) (db.WorkspaceHandoff, error) {
	unknown := workspaceHandoffOutcome{state: workspaceHandoffUnknown, code: "workspace_handoff_publication_unconfirmed"}
	if !input.cancel && input.sides.destinationOffline {
		return h.unavailableHandoffDestination(ctx, row, unknown)
	}
	action := input.sides.source.peerAction(protocol.WorkspaceTransferReceiveStatus, protocol.WorkspaceFolderHandoffReceiveStatus)
	if input.cancel {
		action = input.sides.source.peerAction(protocol.WorkspaceTransferReceiveCancel, protocol.WorkspaceFolderHandoffReceiveCancel)
		defer func() {
			cleanup, stop := context.WithTimeout(context.WithoutCancel(ctx), workspaceHandoffControlTTL)
			defer stop()
			h.cancelWorkspaceHandoffSource(cleanup, row, input.sides.source)
		}()
	}
	command := input.sides.destination.command(row, action)
	command.WorkspaceTransferReceive = &protocol.WorkspaceTransferReceiveCommand{SessionID: row.DestinationSession}
	bound := command.RelayInstance() != ""
	result, err := h.runWorkspaceHandoffOwnerCommand(ctx, command)
	if bound && (err != nil || !validWorkspaceHandoffReceipt(result, row.DestinationSession)) {
		// An alternate claimant can confirm publication and reclaim a stage only after its service restarts.
		command.Action = input.sides.source.peerAction(protocol.WorkspaceTransferReceiveStatus, protocol.WorkspaceFolderHandoffReceiveStatus)
		command.WorkspaceTransferReceive.RecoverReceiptOnly = true
		command.WorkspaceTransferReceive.ReclaimAfterRestart = input.sides.destinationCanReclaim
		result, err = h.runWorkspaceHandoffCommand(ctx, command)
		if err != nil || !validWorkspaceHandoffReceipt(result, row.DestinationSession) || !result.WorkspaceTransferReceive.State.IsProvenTerminal() {
			return h.unavailableHandoffDestination(ctx, row, unknown)
		}
	}
	if err != nil {
		return h.unavailableHandoffDestination(ctx, row, unknown)
	}
	receipt := result.WorkspaceTransferReceive
	if !validWorkspaceHandoffReceipt(result, row.DestinationSession) {
		return h.settleWorkspaceHandoff(ctx, row, unknown)
	}
	switch receipt.State {
	case protocol.WorkspaceTransferReceiving:
		input.readProgress(receipt.Progress)
		return row, nil
	case protocol.WorkspaceTransferReceivePublished:
		if input.sides.source.sourceIsDirectory() &&
			(!protocol.ValidWorkspaceFileSHA256(receipt.SHA256) || receipt.SHA256 != input.sides.destination.TransferSHA256) {
			return h.settleWorkspaceHandoff(ctx, row, unknown)
		}
		return h.settleWorkspaceHandoffReceipt(ctx, row, workspaceHandoffOutcome{state: workspaceHandoffCopied})
	case protocol.WorkspaceTransferReceiveCanceled:
		return h.settleWorkspaceHandoffReceipt(ctx, row, workspaceHandoffOutcome{state: workspaceHandoffCanceled})
	case protocol.WorkspaceTransferReceiveFailed:
		code := "workspace_handoff_target_failed"
		if receipt.Error == protocol.WorkspaceTransferDestinationExists {
			code = workspaceHandoffNameOccupied
		}
		return h.settleWorkspaceHandoffReceipt(ctx, row, workspaceHandoffOutcome{state: workspaceHandoffFailed, code: code})
	case protocol.WorkspaceTransferReceiveUnknown:
		return h.settleWorkspaceHandoffReceipt(ctx, row, unknown)
	default:
		return h.settleWorkspaceHandoff(ctx, row, unknown)
	}
}

func validWorkspaceHandoffReceipt(result protocol.LocalReviewResult, session string) bool {
	receipt := result.WorkspaceTransferReceive
	return result.Error == "" && receipt != nil && receipt.SessionID == session && receipt.SDP == nil
}

func (h *Handler) unavailableHandoffDestination(ctx context.Context, row db.WorkspaceHandoff, unknown workspaceHandoffOutcome) (db.WorkspaceHandoff, error) {
	if time.Now().Before(row.ExpiresAt.Time.Add(protocol.WorkspaceHandoffReceiptGrace)) {
		return row, nil
	}
	settle, stop := context.WithTimeout(context.WithoutCancel(ctx), time.Second)
	defer stop()
	return h.settleWorkspaceHandoff(settle, row, unknown)
}
