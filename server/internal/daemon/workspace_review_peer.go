package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"time"

	"github.com/google/uuid"
	"github.com/multica-ai/multica/server/internal/mirror"
	"github.com/multica-ai/multica/server/internal/workspacereviewpeer"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/pion/webrtc/v4"
)

const workspaceReviewPeerLease = time.Minute
const workspaceReviewPeerLifetime = 5 * time.Minute

var (
	errWorkspaceReviewPeerScope   = errors.New("workspace review peer scope unavailable")
	errWorkspaceReviewPeerCommand = errors.New("invalid workspace review peer command")
	errWorkspaceReviewPeerBusy    = errors.New(protocol.WorkspaceReviewPeerCapacityReached)
	errWorkspaceReviewPeerAnswer  = errors.New("could not prepare workspace review peer answer")
)

type workspaceReviewPeerScope struct {
	instance                                  string
	workspace, runtime, actor, task, resource string
	path, root, kind                          string
}

func (s workspaceReviewPeerScope) runtimeScope() environmentOperationScope {
	return environmentOperationScope{WorkspaceID: s.workspace, RuntimeID: s.runtime}
}

func (d *Daemon) runWorkspaceReviewPeer(ctx context.Context, command protocol.LocalReviewCommand) protocol.LocalReviewResult {
	result := protocol.LocalReviewResult{ClaimToken: command.ClaimToken}
	scope := workspaceReviewPeerScope{
		workspace: command.WorkspaceID, runtime: command.RuntimeID, actor: command.ActorID, task: command.TaskID,
		resource: command.ProjectResourceID, path: command.Path, root: command.DirectoryRoot, kind: command.Scope,
	}
	if !d.environmentServiceOwner || !scope.valid() || !d.environmentRuntimeOwnedHere(scope.runtimeScope()) {
		result.Error = errWorkspaceReviewPeerScope.Error()
		return result
	}
	signal := command.WorkspaceReviewPeer
	if signal == nil || command.WorkspaceTransfer != nil || command.WorkspaceTransferReceive != nil || command.FileOperation != nil ||
		command.FileOperationID != "" || command.RelativePath != "" || command.FileID != "" || command.Environment != nil {
		result.Error = errWorkspaceReviewPeerCommand.Error()
		return result
	}
	if (signal.RequireClaimantInstance || signal.ClaimantInstance != "") && !protocol.ValidLocalReviewRoutingKey(signal.ClaimantInstance) {
		result.Error = errWorkspaceReviewPeerCommand.Error()
		return result
	}
	scope.instance = signal.ClaimantInstance
	var err error
	switch command.Action {
	case protocol.WorkspaceReviewPeerOffer:
		if signal.SessionID != "" || signal.SDP == nil || len(signal.SDP.SDP) > protocol.MaxWorkspaceReviewSDPBytes || signal.SDP.Validate("offer") != nil {
			err = errWorkspaceReviewPeerCommand
			break
		}
		result.WorkspaceReviewPeer, err = d.offerWorkspaceReviewPeer(ctx, scope, signal)
	case protocol.WorkspaceReviewPeerRefresh, protocol.WorkspaceReviewPeerClose:
		id, parseErr := uuid.Parse(signal.SessionID)
		if parseErr != nil || id == uuid.Nil || id.String() != signal.SessionID || signal.ICE != nil || signal.SDP != nil {
			err = errWorkspaceReviewPeerCommand
			break
		}
		result.WorkspaceReviewPeer, err = d.updateWorkspaceReviewPeer(ctx, scope, id, command.Action)
	default:
		err = errWorkspaceReviewPeerCommand
	}
	if err != nil {
		result.Error = err.Error()
	}
	return result
}

func (s workspaceReviewPeerScope) valid() bool {
	if s.workspace == "" || s.runtime == "" || s.actor == "" || (s.task == "") == (s.resource == "") ||
		!filepath.IsAbs(s.path) || (s.task != "" && s.root != "") || (s.resource != "" && !filepath.IsAbs(s.root)) {
		return false
	}
	switch s.kind {
	case "", "run", "directory", "checkout":
		return true
	default:
		return false
	}
}

func (d *Daemon) offerWorkspaceReviewPeer(ctx context.Context, scope workspaceReviewPeerScope, signal *protocol.WorkspaceReviewPeerCommand) (*protocol.WorkspaceReviewPeerResult, error) {
	session, err := newWorkspaceReviewSession(d.recoveryContext(), scope)
	if err != nil {
		return nil, err
	}
	if !d.workspaceReviewPeers.reserve(session) {
		session.cancel()
		return nil, errWorkspaceReviewPeerBusy
	}
	opened := false
	var peer *workspacereviewpeer.Server
	defer func() {
		if !opened {
			d.workspaceReviewPeers.revoke(session)
			if peer != nil {
				_ = peer.Close()
			}
			d.workspaceReviewPeers.release(session)
		}
	}()
	stopOnCanceledOffer := context.AfterFunc(ctx, session.cancel)
	defer stopOnCanceledOffer()
	target, err := d.resolveWorkspaceReviewPeerTarget(ctx, scope)
	if err != nil {
		return nil, err
	}
	var ice webrtc.Configuration
	if signal.ICE != nil {
		ice = mirror.ICEConfigFromProtocol(*signal.ICE).Pion()
	}
	remote := webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: signal.SDP.SDP}
	peer, answer, err := workspacereviewpeer.NewAnswer(session.life, ice, remote, signal.ParallelReads, func(ctx context.Context, request workspacereviewpeer.Request) (json.RawMessage, error) {
		if !d.workspaceReviewPeers.active(session) || !d.environmentRuntimeOwnedHere(scope.runtimeScope()) || !target.unchanged() {
			session.cancel()
			return nil, errWorkspaceReviewPeerScope
		}
		result, err := d.readWorkspaceReviewPeer(ctx, session, target, request)
		if !d.workspaceReviewPeers.active(session) || !d.environmentRuntimeOwnedHere(scope.runtimeScope()) || !target.unchanged() {
			session.cancel()
			return nil, errWorkspaceReviewPeerScope
		}
		return result, err
	})
	if err != nil {
		return nil, errWorkspaceReviewPeerAnswer
	}
	if !stopOnCanceledOffer() || ctx.Err() != nil || len(answer.SDP) > protocol.MaxWorkspaceReviewSDPBytes {
		return nil, errWorkspaceReviewPeerAnswer
	}
	if !d.environmentRuntimeOwnedHere(scope.runtimeScope()) || !target.unchanged() {
		return nil, errWorkspaceReviewPeerScope
	}
	expires, err := d.workspaceReviewPeers.admit(session, target)
	if err != nil {
		return nil, err
	}
	opened = true
	go func() {
		<-peer.Done()
		d.workspaceReviewPeers.revoke(session)
		// Outstanding TURN transactions still consume transport capacity after revocation.
		_ = peer.Close()
		d.workspaceReviewPeers.release(session)
	}()
	return &protocol.WorkspaceReviewPeerResult{
		SessionID: session.id.String(), RelayInstance: scope.instance, ExpiresAt: expires, CancelReads: true, ParallelReads: signal.ParallelReads,
		DirectoryPositions: true, HistoryPositions: true,
		SDP: &protocol.MirrorSessionDescription{Type: "answer", SDP: answer.SDP},
	}, nil
}

func (d *Daemon) updateWorkspaceReviewPeer(ctx context.Context, scope workspaceReviewPeerScope, id uuid.UUID, action string) (*protocol.WorkspaceReviewPeerResult, error) {
	if action == protocol.WorkspaceReviewPeerClose {
		if err := d.workspaceReviewPeers.close(id, scope); err != nil {
			return nil, err
		}
		return &protocol.WorkspaceReviewPeerResult{SessionID: id.String(), RelayInstance: scope.instance, ExpiresAt: time.Now().UTC()}, nil
	}
	session := d.workspaceReviewPeers.find(id, scope)
	if session == nil {
		return nil, errWorkspaceReviewPeerScope
	}
	target, err := d.resolveWorkspaceReviewPeerTarget(ctx, scope)
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if err != nil || target.path != session.target.path || target.bound != session.target.bound || !session.target.unchanged() {
		d.workspaceReviewPeers.revoke(session)
		return nil, errWorkspaceReviewPeerScope
	}
	expires, err := d.workspaceReviewPeers.refresh(session)
	if err != nil {
		return nil, err
	}
	return &protocol.WorkspaceReviewPeerResult{SessionID: id.String(), RelayInstance: scope.instance, ExpiresAt: expires}, nil
}
