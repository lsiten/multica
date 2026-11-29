package daemon

import (
	"context"
	"encoding/hex"
	"errors"
	"strings"

	"github.com/google/uuid"
	"github.com/multica-ai/multica/server/internal/daemon/localreview"
	"github.com/multica-ai/multica/server/internal/mirror"
	"github.com/multica-ai/multica/server/internal/workspacetransfer"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/pion/webrtc/v4"
)

var (
	errWorkspaceGitHandoffScope   = errors.New("Git handoff scope unavailable")
	errWorkspaceGitHandoffCommand = errors.New("invalid Git handoff command")
	errWorkspaceGitHandoffSession = errors.New("Git handoff session unavailable")
	errWorkspaceGitHandoffBusy    = errors.New("Git handoff already reserved or capacity reached")
	errWorkspaceGitHandoffOffer   = errors.New("could not prepare Git handoff offer")
	errWorkspaceGitHandoffAnswer  = errors.New("could not prepare Git handoff answer")
	errWorkspaceGitHandoffStorage = errors.New("Git handoff private staging unavailable")
	errWorkspaceGitHandoffContent = errors.New("Git handoff bundle transfer failed verification")
)

type workspaceGitHandoffScope struct {
	binding   workspaceReviewPeerScope
	selection protocol.WorkspaceGitHandoffSelection
}

func (d *Daemon) runWorkspaceGitHandoff(ctx context.Context, command protocol.LocalReviewCommand) protocol.LocalReviewResult {
	result := protocol.LocalReviewResult{ClaimToken: command.ClaimToken}
	binding := workspaceReviewPeerScope{
		workspace: command.WorkspaceID, runtime: command.RuntimeID, actor: command.ActorID, task: command.TaskID,
		resource: command.ProjectResourceID, path: command.Path, root: command.DirectoryRoot, kind: command.Scope,
	}
	if !d.environmentServiceOwner || !binding.valid() || !d.environmentRuntimeOwnedHere(binding.runtimeScope()) {
		result.Error = errWorkspaceGitHandoffScope.Error()
		return result
	}
	signal := command.WorkspaceGitHandoff
	if signal == nil || command.Environment != nil || command.WorkspaceReviewPeer != nil || command.WorkspaceTransfer != nil ||
		command.WorkspaceTransferReceive != nil || command.WorkspaceLocalHandoff != nil || command.FileOperation != nil ||
		command.FileOperationID != "" || command.RelativePath != "" || command.FileID != "" {
		result.Error = errWorkspaceGitHandoffCommand.Error()
		return result
	}
	scope := workspaceGitHandoffScope{binding: binding, selection: signal.WorkspaceGitHandoffSelection}
	if !scope.validSelection() {
		result.Error = errWorkspaceGitHandoffCommand.Error()
		return result
	}
	receipt, err := d.handleWorkspaceGitHandoff(ctx, scope, command.Action, signal)
	if err != nil {
		result.Error = err.Error()
		return result
	}
	result.WorkspaceGitHandoff = receipt
	return result
}

func (d *Daemon) handleWorkspaceGitHandoff(ctx context.Context, scope workspaceGitHandoffScope, action string, signal *protocol.WorkspaceGitHandoffCommand) (*protocol.WorkspaceGitHandoffResult, error) {
	if (signal.RequireClaimantInstance || signal.ClaimantInstance != "") && !protocol.ValidLocalReviewRoutingKey(signal.ClaimantInstance) {
		return nil, errWorkspaceGitHandoffCommand
	}
	if signal.RecoverReceiptOnly && action != protocol.WorkspaceGitHandoffTargetStatus {
		return nil, errWorkspaceGitHandoffCommand
	}
	switch action {
	case protocol.WorkspaceGitHandoffSourceOffer:
		if signal.SessionID != "" || signal.SDP != nil || signal.Size != nil || signal.SHA256 != "" {
			return nil, errWorkspaceGitHandoffCommand
		}
		return d.startWorkspaceGitHandoffSource(ctx, scope, gitHandoffICE(signal.ICE), signal.Windowed, signal.ClaimantInstance)
	case protocol.WorkspaceGitHandoffTargetOffer:
		manifest, err := gitHandoffManifest(signal.Size, signal.SHA256)
		if err != nil || signal.SessionID != "" || !gitHandoffDescription(signal.SDP, "offer") {
			return nil, errWorkspaceGitHandoffCommand
		}
		offer := webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: signal.SDP.SDP}
		return d.startWorkspaceGitHandoffTarget(ctx, scope, workspaceGitHandoffOffer{
			ice: gitHandoffICE(signal.ICE), offer: offer, manifest: manifest, windowed: signal.Windowed, instance: signal.ClaimantInstance,
		})
	}
	_, validSession := protocol.ParseWorkspaceGitHandoffSession(signal.SessionID)
	if signal.ICE != nil || signal.Size != nil || signal.SHA256 != "" || signal.Windowed || !validSession {
		return nil, errWorkspaceGitHandoffCommand
	}
	if signal.RecoverReceiptOnly {
		if signal.SDP == nil {
			if recovered := d.recoverWorkspaceGitHandoff(ctx, scope, signal.SessionID, true); recovered != nil {
				return recovered, nil
			}
		}
		return nil, errWorkspaceGitHandoffSession
	}
	role := gitHandoffSourceRole
	if action == protocol.WorkspaceGitHandoffTargetStatus || action == protocol.WorkspaceGitHandoffTargetCancel {
		role = gitHandoffTargetRole
	}
	session := d.workspaceGitHandoffs.find(scope, role, signal.SessionID)
	if session == nil {
		if role == gitHandoffTargetRole {
			if recovered := d.recoverWorkspaceGitHandoff(ctx, scope, signal.SessionID, false); recovered != nil {
				return recovered, nil
			}
		}
		return nil, errWorkspaceGitHandoffSession
	}
	if action == protocol.WorkspaceGitHandoffSourceAnswer {
		if !gitHandoffDescription(signal.SDP, "answer") {
			return nil, errWorkspaceGitHandoffCommand
		}
		answer := webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: signal.SDP.SDP}
		if err := session.acceptAnswer(answer); err != nil {
			return nil, err
		}
		return session.status(), nil
	}
	if signal.SDP != nil {
		return nil, errWorkspaceGitHandoffCommand
	}
	switch action {
	case protocol.WorkspaceGitHandoffSourceCancel, protocol.WorkspaceGitHandoffTargetCancel:
		if err := session.stop(ctx); err != nil {
			return nil, err
		}
	case protocol.WorkspaceGitHandoffSourceStatus, protocol.WorkspaceGitHandoffTargetStatus:
	default:
		return nil, errWorkspaceGitHandoffCommand
	}
	return session.status(), nil
}

func (s workspaceGitHandoffScope) validSelection() bool {
	sel := s.selection
	if !validGitHandoffUUID(sel.TransferID) || !validGitHandoffBindingID(sel.ProjectID) || !validGitHandoffBindingID(sel.RepositoryID) ||
		sel.BaseOID == sel.HeadOID || len(sel.BaseOID) != len(sel.HeadOID) || (len(sel.BaseOID) != 40 && len(sel.BaseOID) != 64) {
		return false
	}
	if _, err := normalizeRepositoryAuthURL(sel.RepoURL); err != nil || repoIdentity(sel.RepoURL) == "" {
		return false
	}
	return gitHandoffHex(sel.BaseOID) && gitHandoffHex(sel.HeadOID)
}

func validGitHandoffUUID(value string) bool {
	id, err := uuid.Parse(value)
	return err == nil && id != uuid.Nil && id.String() == value
}

func validGitHandoffBindingID(value string) bool {
	return value != "" && len(value) <= 256 && strings.TrimSpace(value) == value && !strings.ContainsAny(value, "\x00\r\n")
}

func gitHandoffHex(value string) bool {
	for _, b := range value {
		if (b < '0' || b > '9') && (b < 'a' || b > 'f') {
			return false
		}
	}
	return value != ""
}

func gitHandoffDescription(sdp *protocol.MirrorSessionDescription, kind string) bool {
	return sdp != nil && len(sdp.SDP) <= protocol.MaxWorkspaceTransferSDPBytes && sdp.Validate(kind) == nil
}

func gitHandoffICE(config *protocol.MirrorICEConfig) webrtc.Configuration {
	if config == nil {
		return webrtc.Configuration{}
	}
	return mirror.ICEConfigFromProtocol(*config).Pion()
}

func gitHandoffManifest(size *int64, sha string) (workspacetransfer.Manifest, error) {
	var manifest workspacetransfer.Manifest
	if size == nil || *size <= 0 || *size > localreview.MaxGitHandoffBundleBytes ||
		len(sha) != hex.EncodedLen(len(manifest.SHA256)) || !gitHandoffHex(sha) {
		return manifest, errWorkspaceGitHandoffCommand
	}
	if _, err := hex.Decode(manifest.SHA256[:], []byte(sha)); err != nil {
		return manifest, errWorkspaceGitHandoffCommand
	}
	manifest.Size = *size
	return manifest, nil
}
