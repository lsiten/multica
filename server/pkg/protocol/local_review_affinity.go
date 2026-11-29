package protocol

import (
	"crypto/sha256"
	"encoding/hex"
	"strings"
)

type LocalReviewClaimRequest struct {
	InstanceToken string `json:"instance_token,omitempty"`
}

// LocalReviewInstance derives a public routing key without disclosing the claimant token.
func LocalReviewInstance(token string) string {
	if len(token) < 26 || len(token) > 64 || strings.IndexFunc(token, func(r rune) bool {
		return !(r >= 'A' && r <= 'Z' || r >= '2' && r <= '7')
	}) >= 0 {
		return ""
	}
	digest := sha256.Sum256([]byte(token))
	return hex.EncodeToString(digest[:16])
}

const workspaceDownloadInstancePrefix = "d1."

func WorkspaceDownloadSessionID(instance, nonce string) string {
	if instance == "" {
		return nonce
	}
	return workspaceDownloadInstancePrefix + instance + "." + nonce
}

func (command LocalReviewCommand) RelayInstance() string {
	if signal := command.WorkspaceTransferReceive; signal != nil && !signal.RecoverReceiptOnly {
		switch command.Action {
		case WorkspaceTransferReceiveStatus, WorkspaceTransferReceiveCancel, WorkspaceFolderHandoffReceiveStatus, WorkspaceFolderHandoffReceiveCancel:
			return WorkspaceDownloadSessionInstance(signal.SessionID)
		}
	}
	if signal := command.WorkspaceGitHandoff; signal != nil && !signal.RecoverReceiptOnly {
		switch command.Action {
		case WorkspaceGitHandoffSourceAnswer, WorkspaceGitHandoffSourceStatus, WorkspaceGitHandoffSourceCancel,
			WorkspaceGitHandoffTargetStatus, WorkspaceGitHandoffTargetCancel:
			instance, _ := ParseWorkspaceGitHandoffSession(signal.SessionID)
			return instance
		}
	}
	if command.WorkspaceReviewPeer != nil && (command.Action == WorkspaceReviewPeerRefresh || command.Action == WorkspaceReviewPeerClose) {
		return command.WorkspaceReviewPeer.ClaimantInstance
	}
	if command.WorkspaceTransfer == nil {
		return ""
	}
	switch command.Action {
	case WorkspaceTransferAnswer, WorkspaceTransferCancel, WorkspaceTransferRenew, WorkspaceFolderHandoffAnswer, WorkspaceFolderHandoffCancel:
	default:
		return ""
	}
	return WorkspaceDownloadSessionInstance(command.WorkspaceTransfer.SessionID)
}

func WorkspaceDownloadSessionInstance(sessionID string) string {
	value, ok := strings.CutPrefix(sessionID, workspaceDownloadInstancePrefix)
	if !ok {
		return ""
	}
	instance, nonce, ok := strings.Cut(value, ".")
	if !ok || len(instance) != 32 || len(nonce) != 48 {
		return ""
	}
	if _, err := hex.DecodeString(instance + nonce); err != nil {
		return ""
	}
	return instance
}

func (command LocalReviewCommand) RequiresRelayInstance() bool {
	if signal := command.WorkspaceTransferReceive; signal != nil {
		return signal.RequireClaimantInstance || signal.RecoverReceiptOnly
	}
	if command.WorkspaceGitHandoff != nil {
		return command.WorkspaceGitHandoff.RequireClaimantInstance || command.WorkspaceGitHandoff.RecoverReceiptOnly
	}
	if command.Action == WorkspaceReviewPeerOffer && command.WorkspaceReviewPeer != nil {
		return command.WorkspaceReviewPeer.RequireClaimantInstance
	}
	return (command.Action == WorkspaceTransferOffer || command.Action == WorkspaceFolderHandoffOffer) && command.WorkspaceTransfer != nil &&
		(command.WorkspaceTransfer.RequireClaimantInstance || command.WorkspaceTransfer.Resume != nil)
}

func ValidLocalReviewRoutingKey(key string) bool {
	if len(key) != 32 || key != strings.ToLower(key) {
		return false
	}
	_, err := hex.DecodeString(key)
	return err == nil
}

func (claim *LocalReviewClaim) BindPeerOffer(instance string) {
	if claim.Command == nil || instance == "" {
		return
	}
	switch claim.Command.Action {
	case WorkspaceTransferReceiveOffer, WorkspaceFolderHandoffReceiveOffer:
		if signal := claim.Command.WorkspaceTransferReceive; signal != nil && signal.RequireClaimantInstance {
			bound := *signal
			bound.ClaimantInstance = instance
			claim.Command.WorkspaceTransferReceive = &bound
		}
	case WorkspaceGitHandoffSourceOffer, WorkspaceGitHandoffTargetOffer:
		if signal := claim.Command.WorkspaceGitHandoff; signal != nil && signal.RequireClaimantInstance {
			bound := *signal
			bound.ClaimantInstance = instance
			claim.Command.WorkspaceGitHandoff = &bound
		}
	case WorkspaceTransferOffer, WorkspaceFolderHandoffOffer:
		if claim.Command.WorkspaceTransfer == nil {
			return
		}
		signal := *claim.Command.WorkspaceTransfer
		signal.ClaimantInstance = instance
		claim.Command.WorkspaceTransfer = &signal
	case WorkspaceReviewPeerOffer:
		if signal := claim.Command.WorkspaceReviewPeer; signal != nil && signal.RequireClaimantInstance {
			bound := *signal
			bound.ClaimantInstance = instance
			claim.Command.WorkspaceReviewPeer = &bound
		}
	}
}
