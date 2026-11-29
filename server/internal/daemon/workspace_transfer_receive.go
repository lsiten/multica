package daemon

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"path/filepath"
	"time"

	"github.com/multica-ai/multica/server/internal/daemon/workspacefiles"
	"github.com/multica-ai/multica/server/internal/mirror"
	"github.com/multica-ai/multica/server/internal/workspacetransfer"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/pion/webrtc/v4"
)

const (
	workspaceReceiveAnswerTTL = 20 * time.Second
	workspaceReceiveTTL       = 30 * time.Minute
)

var (
	errWorkspaceReceiveScope   = errors.New("workspace transfer destination scope unavailable")
	errWorkspaceReceiveCommand = errors.New("invalid workspace receive command")
	errWorkspaceReceiveSession = errors.New("workspace receive session unavailable")
	errWorkspaceReceiveBusy    = errors.New("workspace receive capacity reached")
	errWorkspaceReceiveAnswer  = errors.New("could not prepare workspace receive answer")
)

type workspaceReceiveScope struct {
	workspace, runtime, actor, task, resource string
	root, path, relative, kind                string
	folder                                    bool
}

func (s workspaceReceiveScope) runtimeScope() environmentOperationScope {
	return environmentOperationScope{WorkspaceID: s.workspace, RuntimeID: s.runtime}
}

func (d *Daemon) runWorkspaceReceive(ctx context.Context, command protocol.LocalReviewCommand) protocol.LocalReviewResult {
	result := protocol.LocalReviewResult{ClaimToken: command.ClaimToken}
	scope := workspaceReceiveScope{
		workspace: command.WorkspaceID, runtime: command.RuntimeID, actor: command.ActorID,
		task: command.TaskID, resource: command.ProjectResourceID, kind: command.Scope,
		root: command.DirectoryRoot, path: command.Path, relative: command.RelativePath,
		folder: protocol.IsWorkspaceFolderHandoffReceiveAction(command.Action),
	}
	if !d.environmentServiceOwner || scope.workspace == "" || scope.runtime == "" || scope.actor == "" ||
		(scope.task == "") == (scope.resource == "") || !d.environmentRuntimeOwnedHere(scope.runtimeScope()) {
		result.Error = errWorkspaceReceiveScope.Error()
		return result
	}
	signal := command.WorkspaceTransferReceive
	if signal == nil || command.WorkspaceTransfer != nil || command.FileOperation != nil {
		result.Error = errWorkspaceReceiveCommand.Error()
		return result
	}
	if ((signal.RequireClaimantInstance || signal.ClaimantInstance != "") && !protocol.ValidLocalReviewRoutingKey(signal.ClaimantInstance)) ||
		(signal.ReclaimAfterRestart && !signal.RecoverReceiptOnly) ||
		(signal.RecoverReceiptOnly && command.Action != protocol.WorkspaceTransferReceiveStatus && command.Action != protocol.WorkspaceFolderHandoffReceiveStatus) {
		result.Error = errWorkspaceReceiveCommand.Error()
		return result
	}
	if scope.folder && (command.Environment != nil || command.FileOperationID != "" ||
		command.WorkspaceLocalHandoff != nil || command.WorkspaceReviewPeer != nil) {
		result.Error = errWorkspaceReceiveCommand.Error()
		return result
	}
	var err error
	switch command.Action {
	case protocol.WorkspaceTransferReceiveOffer, protocol.WorkspaceFolderHandoffReceiveOffer:
		manifest, parseErr := parseWorkspaceReceiveOffer(signal)
		if parseErr != nil {
			err = parseErr
			break
		}
		if scope.folder && (!protocol.ValidWorkspaceFolderHandoffArchiveSize(manifest.Size) || !protocol.ValidWorkspaceFileSHA256(signal.SHA256)) {
			err = errWorkspaceReceiveCommand
			break
		}
		input := workspaceReceiveOffer{scope: scope, manifest: manifest, signal: signal}
		result.WorkspaceTransferReceive, err = d.answerWorkspaceReceive(ctx, input)
	case protocol.WorkspaceTransferReceiveStatus, protocol.WorkspaceTransferReceiveCancel,
		protocol.WorkspaceFolderHandoffReceiveStatus, protocol.WorkspaceFolderHandoffReceiveCancel:
		if signal.SDP != nil || signal.ICE != nil || signal.Size != nil || signal.SHA256 != "" || signal.SessionID == "" || signal.Windowed {
			err = errWorkspaceReceiveCommand
			break
		}
		var session *workspaceReceive
		if !signal.RecoverReceiptOnly {
			session = d.workspaceReceives.find(scope, signal.SessionID)
		}
		if session == nil {
			if recovered := d.recoverWorkspaceReceive(ctx, scope, signal.SessionID, workspaceReceiveRecoveryFor(signal)); recovered != nil {
				result.WorkspaceTransferReceive = recovered
				break
			}
			err = errWorkspaceReceiveSession
			break
		}
		if command.Action == protocol.WorkspaceTransferReceiveCancel || command.Action == protocol.WorkspaceFolderHandoffReceiveCancel {
			if err = session.stop(ctx); err != nil {
				break
			}
		}
		result.WorkspaceTransferReceive = session.status()
	case protocol.WorkspaceTransferReceiveVerify, protocol.WorkspaceFolderHandoffReceiveVerify:
		if signal.SDP != nil || signal.ICE != nil || signal.Size != nil || signal.SessionID != "" || signal.Windowed || !protocol.ValidWorkspaceFileSHA256(signal.SHA256) {
			err = errWorkspaceReceiveCommand
			break
		}
		result.WorkspaceTransferReceive, err = d.verifyWorkspaceHandoffDestination(ctx, scope, signal.SHA256)
	default:
		err = errWorkspaceReceiveCommand
	}
	if err != nil {
		result.Error = err.Error()
	}
	return result
}

func parseWorkspaceReceiveOffer(signal *protocol.WorkspaceTransferReceiveCommand) (workspacetransfer.Manifest, error) {
	manifest := workspacetransfer.Manifest{}
	if signal.SessionID != "" || signal.Size == nil || *signal.Size < 0 || len(signal.SHA256) != 2*sha256.Size ||
		signal.SDP == nil || len(signal.SDP.SDP) > protocol.MaxWorkspaceTransferSDPBytes || signal.SDP.Validate("offer") != nil {
		return manifest, errWorkspaceReceiveCommand
	}
	if _, err := hex.Decode(manifest.SHA256[:], []byte(signal.SHA256)); err != nil {
		return manifest, errWorkspaceReceiveCommand
	}
	manifest.Size = *signal.Size
	return manifest, nil
}

type workspaceReceiveOffer struct {
	scope    workspaceReceiveScope
	manifest workspacetransfer.Manifest
	signal   *protocol.WorkspaceTransferReceiveCommand
}

func (d *Daemon) answerWorkspaceReceive(ctx context.Context, input workspaceReceiveOffer) (*protocol.WorkspaceTransferReceiveResult, error) {
	if !workspacefiles.SupportsHandoff() || d.localPathLocks == nil {
		return nil, workspacefiles.ErrHandoffUnavailable
	}
	life, cancel := context.WithTimeout(d.recoveryContext(), workspaceReceiveTTL)
	deadline, _ := life.Deadline()
	session := newWorkspaceReceive(input.scope, input.manifest.Size, deadline, cancel, input.signal.ClaimantInstance)
	if !d.workspaceReceives.reserve(session) {
		cancel()
		return nil, errWorkspaceReceiveBusy
	}
	handedOff := false
	defer func() {
		if !handedOff {
			cancel()
			d.workspaceReceives.release(session, time.Time{})
		}
	}()
	prepare, stop := context.WithTimeout(ctx, workspaceReceiveAnswerTTL)
	defer stop()
	stopOnShutdown := context.AfterFunc(life, stop)
	defer stopOnShutdown()

	target, err := d.prepareWorkspaceReceiveTarget(prepare, input)
	if err != nil {
		return nil, err
	}
	defer func() {
		if !handedOff {
			if target.close() == nil {
				d.workspaceReceiveJournal.forgetStage(session.scope.receiptName(session.id))
			}
		}
	}()
	if err := d.recordWorkspaceReceiveStage(session, target); err != nil {
		return nil, errWorkspaceReceiveTarget
	}
	var ice webrtc.Configuration
	if input.signal.ICE != nil {
		ice = mirror.ICEConfigFromProtocol(*input.signal.ICE).Pion()
	}
	remote := webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: input.signal.SDP.SDP}
	newAnswer := workspacetransfer.NewAnswer
	if input.scope.folder {
		newAnswer = workspacetransfer.NewFolderAnswer
	}
	peer, answer, err := newAnswer(prepare, ice, remote)
	if err != nil {
		return nil, errWorkspaceReceiveAnswer
	}
	if len(answer.SDP) > protocol.MaxWorkspaceTransferSDPBytes || prepare.Err() != nil {
		peer.Close()
		return nil, errWorkspaceReceiveAnswer
	}
	response := session.status()
	response.SDP = &protocol.MirrorSessionDescription{Type: "answer", SDP: answer.SDP}
	response.Windowed = input.signal.Windowed
	handedOff = true
	go d.receiveWorkspaceFile(life, session, workspaceReceiveStream{peer: peer, target: target, manifest: input.manifest, windowed: input.signal.Windowed})
	return response, nil
}

func (d *Daemon) workspaceReceivePath(ctx context.Context, scope workspaceReceiveScope) (string, error) {
	switch scope.kind {
	case "", "run", "directory":
	default:
		return "", errWorkspaceReceiveCommand
	}
	if !filepath.IsAbs(scope.path) || !protocol.ValidWorkspaceOperationPath(scope.relative) {
		return "", errWorkspaceReceiveCommand
	}
	if scope.folder && (scope.path != filepath.Clean(scope.path) || (scope.root != "" && scope.root != filepath.Clean(scope.root))) {
		return "", errWorkspaceReceiveCommand
	}
	if scope.resource == "" {
		if scope.root != "" {
			return "", errWorkspaceReceiveCommand
		}
		request := worktreeReviewRequest{WorkspaceID: scope.workspace, RuntimeID: scope.runtime, TaskID: scope.task, Path: scope.path, Scope: scope.kind}
		resolved, owner, err := d.resolveReviewDirectory(ctx, request)
		if err != nil {
			return "", errWorkspaceReceiveScope
		}
		if selected, err := filepath.EvalSymlinks(scope.path); err == nil {
			// Review reads can widen a selection to its Git root. A file
			// placement retains the authorized subdirectory when it exists.
			if relative, err := filepath.Rel(resolved, selected); err == nil && filepath.IsLocal(relative) {
				resolved = selected
			}
		}
		owner, err = filepath.EvalSymlinks(owner)
		if err != nil {
			return "", errWorkspaceReceiveScope
		}
		if selector, err := filepath.Rel(owner, resolved); err == nil && filepath.IsLocal(selector) &&
			selector != "." && !protocol.ValidWorkspaceOperationPath(filepath.ToSlash(selector)) {
			return "", errWorkspaceReceiveScope
		}
		return resolved, nil
	}
	if !filepath.IsAbs(scope.root) {
		return "", errWorkspaceReceiveScope
	}
	resolved, err := resolveProjectDirectoryReadPath(protocol.LocalReviewCommand{Path: scope.path, DirectoryRoot: scope.root})
	if err != nil {
		return "", errWorkspaceReceiveScope
	}
	bound, err := filepath.EvalSymlinks(scope.root)
	if err != nil {
		return "", errWorkspaceReceiveScope
	}
	selector, err := filepath.Rel(bound, resolved)
	if err != nil || (selector != "." && !protocol.ValidWorkspaceOperationPath(filepath.ToSlash(selector))) {
		return "", errWorkspaceReceiveScope
	}
	return resolved, nil
}
