package handler

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

const (
	workspaceGitHandoffMaxBundleBytes = 256 << 20
	workspaceGitHandoffUnknownCode    = "workspace_git_handoff_publication_unconfirmed"
	workspaceGitHandoffSetupCode      = "workspace_git_handoff_setup_failed"
)

type workspaceGitHandoffSetup struct {
	sides    workspaceHandoffSides
	ice      protocol.MirrorICEConfig
	request  *http.Request
	windowed bool
}

func (h *Handler) startWorkspaceGitHandoffPeers(ctx context.Context, row db.WorkspaceHandoff, setup workspaceGitHandoffSetup) (db.WorkspaceHandoff, error) {
	if !h.workspaceGitHandoffStillAuthorized(ctx, setup.request, row) {
		return h.failWorkspaceGitHandoffSetup(ctx, row, setup.sides)
	}
	source := setup.sides.source.gitCommand(row, protocol.WorkspaceGitHandoffSourceOffer)
	source.WorkspaceGitHandoff.ICE = &setup.ice
	source.WorkspaceGitHandoff.Windowed = setup.windowed
	source.WorkspaceGitHandoff.RequireClaimantInstance = setup.sides.source.gitClaimAffinity
	result, err := h.runWorkspaceHandoffCommand(ctx, source)
	offer := result.WorkspaceGitHandoff
	if offer != nil {
		if _, valid := protocol.ParseWorkspaceGitHandoffSession(offer.SessionID); valid {
			row.SourceSession = offer.SessionID
		}
	}
	if err != nil || result.Error != "" || !validGitHandoffOffer(offer) || (offer.Windowed && !setup.windowed) ||
		(source.WorkspaceGitHandoff.RequireClaimantInstance && !boundGitHandoffSession(row.SourceSession)) {
		return h.failWorkspaceGitHandoffSetup(ctx, row, setup.sides)
	}

	target := setup.sides.destination.gitCommand(row, protocol.WorkspaceGitHandoffTargetOffer)
	target.WorkspaceGitHandoff.SDP, target.WorkspaceGitHandoff.ICE = offer.SDP, &setup.ice
	target.WorkspaceGitHandoff.Size, target.WorkspaceGitHandoff.SHA256 = offer.Size, offer.SHA256
	target.WorkspaceGitHandoff.Windowed = offer.Windowed
	target.WorkspaceGitHandoff.RequireClaimantInstance = setup.sides.destination.gitClaimAffinity
	result, err = h.runWorkspaceHandoffCommand(ctx, target)
	answer := result.WorkspaceGitHandoff
	if answer != nil {
		if _, valid := protocol.ParseWorkspaceGitHandoffSession(answer.SessionID); valid {
			row.DestinationSession = answer.SessionID
		}
	}
	if err != nil || result.Error != "" || !validGitHandoffAnswer(answer) || answer.Windowed != offer.Windowed || !offer.ExpiresAt.After(time.Now()) ||
		(target.WorkspaceGitHandoff.RequireClaimantInstance && !boundGitHandoffSession(row.DestinationSession)) ||
		!h.workspaceGitHandoffStillAuthorized(ctx, setup.request, row) {
		return h.failWorkspaceGitHandoffSetup(ctx, row, setup.sides)
	}

	bound, err := h.Queries.BindWorkspaceHandoffSessions(ctx, db.BindWorkspaceHandoffSessionsParams{
		WorkspaceID: row.WorkspaceID, ActorID: row.ActorID, ID: row.ID, SourceSession: row.SourceSession,
		DestinationSession: row.DestinationSession, ExpiresAt: handoffDeadline(answer.ExpiresAt),
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return h.failWorkspaceGitHandoffSetup(ctx, row, setup.sides)
	}
	if err != nil {
		h.cleanupWorkspaceGitHandoff(ctx, row, setup.sides)
		return db.WorkspaceHandoff{}, err
	}

	source = setup.sides.source.gitCommand(bound, protocol.WorkspaceGitHandoffSourceAnswer)
	source.WorkspaceGitHandoff.SessionID, source.WorkspaceGitHandoff.SDP = bound.SourceSession, answer.SDP
	result, err = h.runWorkspaceHandoffCommand(ctx, source)
	sending := result.WorkspaceGitHandoff
	if err != nil || result.Error != "" || !validGitHandoffStatus(sending, bound.SourceSession) ||
		(sending.State != protocol.WorkspaceGitHandoffSending && sending.State != protocol.WorkspaceGitHandoffStaged) || sending.IsolatedRef != "" || sending.Error != "" {
		// An answer might have reached the peer despite a lost reply. Let the
		// target confirm cancellation or publication before settling anything.
		cleanup, stop := context.WithTimeout(context.WithoutCancel(ctx), workspaceHandoffControlTTL)
		defer stop()
		return h.syncWorkspaceGitHandoff(cleanup, bound, workspaceHandoffSync{sides: setup.sides, cancel: true})
	}
	return bound, nil
}

func (h *Handler) workspaceGitHandoffStillAuthorized(ctx context.Context, request *http.Request, row db.WorkspaceHandoff) bool {
	if _, err := h.Queries.GetMemberByUserAndWorkspace(ctx, db.GetMemberByUserAndWorkspaceParams{UserID: row.ActorID, WorkspaceID: row.WorkspaceID}); err != nil {
		return false
	}
	_, ok := h.reauthorizeWorkspaceGitHandoff(&rpcResponseCapture{}, request.WithContext(ctx), row, false)
	return ok
}

func validGitHandoffOffer(offer *protocol.WorkspaceGitHandoffResult) bool {
	return validGitHandoffSDP(offer, "offer", protocol.WorkspaceGitHandoffOffered) && offer.Size != nil &&
		*offer.Size > 0 && *offer.Size <= workspaceGitHandoffMaxBundleBytes && len(offer.SHA256) == 64 && gitHandoffLowerHex(offer.SHA256)
}

func validGitHandoffAnswer(answer *protocol.WorkspaceGitHandoffResult) bool {
	return validGitHandoffSDP(answer, "answer", protocol.WorkspaceGitHandoffReceiving) && answer.Size == nil && answer.SHA256 == ""
}

func validGitHandoffSDP(result *protocol.WorkspaceGitHandoffResult, kind string, state protocol.WorkspaceGitHandoffState) bool {
	if result == nil || result.State != state || result.IsolatedRef != "" || result.Error != "" || !result.ExpiresAt.After(time.Now()) ||
		result.SDP == nil || len(result.SDP.SDP) > protocol.MaxWorkspaceTransferSDPBytes || result.SDP.Validate(kind) != nil {
		return false
	}
	_, valid := protocol.ParseWorkspaceGitHandoffSession(result.SessionID)
	return valid
}

func validGitHandoffStatus(result *protocol.WorkspaceGitHandoffResult, session string) bool {
	_, valid := protocol.ParseWorkspaceGitHandoffSession(session)
	return valid && result != nil && result.SessionID == session && result.SDP == nil &&
		result.Size == nil && result.SHA256 == "" && !result.Windowed
}

func boundGitHandoffSession(session string) bool {
	instance, _ := protocol.ParseWorkspaceGitHandoffSession(session)
	return instance != ""
}

func (h *Handler) failWorkspaceGitHandoffSetup(ctx context.Context, row db.WorkspaceHandoff, sides workspaceHandoffSides) (db.WorkspaceHandoff, error) {
	h.cleanupWorkspaceGitHandoff(ctx, row, sides)
	settle, release := context.WithTimeout(context.WithoutCancel(ctx), time.Second)
	defer release()
	return h.settleWorkspaceHandoff(settle, row, workspaceHandoffOutcome{state: workspaceHandoffFailed, code: workspaceGitHandoffSetupCode})
}

func (h *Handler) cleanupWorkspaceGitHandoff(ctx context.Context, row db.WorkspaceHandoff, sides workspaceHandoffSides) {
	cleanup, stop := context.WithTimeout(context.WithoutCancel(ctx), workspaceHandoffControlTTL)
	defer stop()
	sourceDone := make(chan struct{})
	go func() {
		defer close(sourceDone)
		h.cancelWorkspaceGitHandoffSource(cleanup, row, sides.source)
	}()
	if row.DestinationSession != "" {
		target := sides.destination.gitCommand(row, protocol.WorkspaceGitHandoffTargetCancel)
		target.WorkspaceGitHandoff.SessionID = row.DestinationSession
		h.runWorkspaceHandoffCommand(cleanup, target)
	}
	<-sourceDone
}

func (h *Handler) cancelWorkspaceGitHandoffSource(ctx context.Context, row db.WorkspaceHandoff, source workspaceHandoffBinding) {
	if row.SourceSession != "" {
		command := source.gitCommand(row, protocol.WorkspaceGitHandoffSourceCancel)
		command.WorkspaceGitHandoff.SessionID = row.SourceSession
		h.runWorkspaceHandoffCommand(ctx, command)
	}
}

func (h *Handler) syncWorkspaceGitHandoff(ctx context.Context, row db.WorkspaceHandoff, input workspaceHandoffSync) (db.WorkspaceHandoff, error) {
	switch row.State {
	case workspaceHandoffStarting:
		if input.cancel {
			var err error
			row, err = h.settleWorkspaceHandoff(ctx, row, workspaceHandoffOutcome{state: workspaceHandoffCanceled})
			if err != nil || row.State != workspaceHandoffReceiving {
				return row, err
			}
		} else if !row.ExpiresAt.Time.After(time.Now()) {
			return h.settleWorkspaceHandoff(ctx, row, workspaceHandoffOutcome{state: workspaceHandoffFailed, code: workspaceGitHandoffSetupCode})
		} else {
			return row, nil
		}
	case workspaceHandoffReceiving:
	case workspaceHandoffCopied, workspaceHandoffFailed, workspaceHandoffCanceled, workspaceHandoffUnknown:
		return row, nil
	default:
		return db.WorkspaceHandoff{}, errors.New("invalid Git handoff state")
	}
	return h.refreshWorkspaceGitHandoffReceipt(ctx, row, input)
}

func (h *Handler) refreshWorkspaceGitHandoffReceipt(ctx context.Context, row db.WorkspaceHandoff, input workspaceHandoffSync) (db.WorkspaceHandoff, error) {
	unknown := workspaceHandoffOutcome{state: workspaceHandoffUnknown, code: workspaceGitHandoffUnknownCode}
	if !input.cancel && input.sides.destinationOffline {
		return h.unavailableHandoffDestination(ctx, row, unknown)
	}
	action := protocol.WorkspaceGitHandoffTargetStatus
	if input.cancel {
		action = protocol.WorkspaceGitHandoffTargetCancel
		defer func() {
			cleanup, stop := context.WithTimeout(context.WithoutCancel(ctx), workspaceHandoffControlTTL)
			defer stop()
			h.cancelWorkspaceGitHandoffSource(cleanup, row, input.sides.source)
		}()
	}
	command := input.sides.destination.gitCommand(row, action)
	command.WorkspaceGitHandoff.SessionID = row.DestinationSession
	bound := boundGitHandoffSession(row.DestinationSession)
	result, err := h.runWorkspaceHandoffOwnerCommand(ctx, command)
	if bound && (err != nil || result.Error != "" || !validGitHandoffStatus(result.WorkspaceGitHandoff, row.DestinationSession)) {
		// A replacement process can confirm a durable receipt, but cannot
		// determine liveness or cancel the original process's peer.
		command.Action = protocol.WorkspaceGitHandoffTargetStatus
		command.WorkspaceGitHandoff.RecoverReceiptOnly = true
		result, err = h.runWorkspaceHandoffCommand(ctx, command)
		if err != nil || result.Error != "" || !validGitHandoffStatus(result.WorkspaceGitHandoff, row.DestinationSession) {
			return h.unavailableHandoffDestination(ctx, row, unknown)
		}
		switch result.WorkspaceGitHandoff.State {
		case protocol.WorkspaceGitHandoffPublished, protocol.WorkspaceGitHandoffCanceled, protocol.WorkspaceGitHandoffFailed:
		default:
			return h.unavailableHandoffDestination(ctx, row, unknown)
		}
	}
	if err != nil {
		return h.unavailableHandoffDestination(ctx, row, unknown)
	}
	receipt := result.WorkspaceGitHandoff
	if result.Error != "" || !validGitHandoffStatus(receipt, row.DestinationSession) ||
		(receipt.State != protocol.WorkspaceGitHandoffPublished && receipt.IsolatedRef != "") {
		return h.settleWorkspaceHandoff(ctx, row, unknown)
	}
	switch receipt.State {
	case protocol.WorkspaceGitHandoffReceiving:
		if receipt.Error != "" || !time.Now().Before(row.ExpiresAt.Time.Add(protocol.WorkspaceHandoffReceiptGrace)) {
			return h.settleWorkspaceHandoff(ctx, row, unknown)
		}
		input.readProgress(receipt.Progress)
		return row, nil
	case protocol.WorkspaceGitHandoffPublished:
		if receipt.IsolatedRef != workspaceGitHandoffRef(row) || receipt.Error != "" {
			return h.settleWorkspaceHandoff(ctx, row, unknown)
		}
		return h.settleWorkspaceHandoffReceipt(ctx, row, workspaceHandoffOutcome{state: workspaceHandoffCopied})
	case protocol.WorkspaceGitHandoffCanceled:
		return h.settleWorkspaceHandoffReceipt(ctx, row, workspaceHandoffOutcome{state: workspaceHandoffCanceled})
	case protocol.WorkspaceGitHandoffFailed:
		return h.settleWorkspaceHandoffReceipt(ctx, row, workspaceHandoffOutcome{state: workspaceHandoffFailed, code: "workspace_git_handoff_target_failed"})
	case protocol.WorkspaceGitHandoffUnknown:
		return h.settleWorkspaceHandoffReceipt(ctx, row, unknown)
	default:
		return h.settleWorkspaceHandoff(ctx, row, unknown)
	}
}
