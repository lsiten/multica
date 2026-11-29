package daemon

import (
	"context"
	"encoding/hex"
	"os"
	"strings"
	"time"

	"github.com/multica-ai/multica/server/internal/daemon/localreview"
	"github.com/multica-ai/multica/server/internal/workspacetransfer"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/pion/webrtc/v4"
)

type workspaceGitHandoffOffer struct {
	instance string
	ice      webrtc.Configuration
	offer    webrtc.SessionDescription
	manifest workspacetransfer.Manifest
	windowed bool
}

type workspaceGitHandoffTarget struct {
	target     workspaceReviewPeerTarget
	common     string
	commonInfo os.FileInfo
	request    localreview.GitHandoffRequest
	receiver   *workspacetransfer.Receiver
	file       workspaceGitHandoffFile
	manifest   workspacetransfer.Manifest
	windowed   bool
}

func (d *Daemon) startWorkspaceGitHandoffTarget(ctx context.Context, scope workspaceGitHandoffScope, offer workspaceGitHandoffOffer) (*protocol.WorkspaceGitHandoffResult, error) {
	if d.localPathLocks == nil {
		return nil, errWorkspaceGitHandoffScope
	}
	s, err := d.workspaceGitHandoffs.reserve(d.recoveryContext(), scope, gitHandoffTargetRole, offer.manifest.Size, offer.instance)
	if err != nil {
		return nil, err
	}
	started := false
	defer func() {
		if !started {
			d.workspaceGitHandoffs.release(s, time.Time{})
		}
	}()
	prepare, cancel := context.WithTimeout(ctx, workspaceReceiveAnswerTTL)
	defer cancel()
	stopOnShutdown := context.AfterFunc(s.life, cancel)
	defer stopOnShutdown()

	target, err := d.resolveWorkspaceReviewPeerTarget(prepare, scope.binding)
	if err != nil {
		return nil, errWorkspaceGitHandoffScope
	}
	request := scope.repository(target.path)
	common, err := localreview.GitHandoffCommonDirectory(prepare, request)
	if err != nil {
		return nil, gitHandoffRepositoryError(err)
	}
	commonInfo, err := os.Stat(common)
	if err != nil || !commonInfo.IsDir() {
		return nil, errWorkspaceGitHandoffScope
	}
	file, err := d.newWorkspaceGitHandoffDirectory()
	if err != nil {
		return nil, err
	}
	defer func() {
		if !started {
			file.remove()
		}
	}()
	file.file, err = os.CreateTemp(file.dir, "receive-*.bundle")
	if err != nil {
		return nil, errWorkspaceGitHandoffStorage
	}
	request.ScratchDirectory = file.dir
	if err := d.recordWorkspaceGitHandoffReceiving(s); err != nil {
		return nil, errWorkspaceGitHandoffStorage
	}
	receiver, answer, err := workspacetransfer.NewAnswer(prepare, offer.ice, offer.offer)
	if err != nil {
		return nil, errWorkspaceGitHandoffAnswer
	}
	sdp := &protocol.MirrorSessionDescription{Type: "answer", SDP: answer.SDP}
	if !gitHandoffDescription(sdp, "answer") || prepare.Err() != nil || !target.unchanged() {
		receiver.Close()
		return nil, errWorkspaceGitHandoffAnswer
	}

	deadline, _ := s.life.Deadline()
	s.setState(protocol.WorkspaceGitHandoffReceiving, deadline)
	response := s.status()
	response.SDP, response.Windowed = sdp, offer.windowed
	started = true
	go d.receiveWorkspaceGitHandoff(s, workspaceGitHandoffTarget{
		target: target, common: common, commonInfo: commonInfo, request: request,
		receiver: receiver, file: file, manifest: offer.manifest, windowed: offer.windowed,
	})
	return response, nil
}

func (d *Daemon) receiveWorkspaceGitHandoff(s *workspaceGitHandoffSession, target workspaceGitHandoffTarget) {
	receive := target.receiver.Receive
	if target.windowed {
		receive = target.receiver.ReceiveWindowed
	}
	err := receive(s.life, workspacetransfer.Destination{
		Manifest: target.manifest, Writer: workspaceReceiveWriter{Writer: target.file.file, received: &s.receivedBytes},
	})
	var outcome workspaceGitHandoffOutcome
	switch {
	case err != nil:
		outcome = gitHandoffStreamFailure(s)
	case target.file.file.Close() != nil:
		outcome = workspaceGitHandoffOutcome{state: protocol.WorkspaceGitHandoffFailed, err: errWorkspaceGitHandoffStorage}
	default:
		outcome = d.publishWorkspaceGitHandoff(s, target)
	}
	if err := target.file.remove(); err != nil && outcome.state != protocol.WorkspaceGitHandoffPublished && outcome.state != protocol.WorkspaceGitHandoffUnknown {
		outcome = workspaceGitHandoffOutcome{state: protocol.WorkspaceGitHandoffFailed, err: errWorkspaceGitHandoffStorage}
	}
	retireAt := d.completeWorkspaceGitHandoff(s, outcome)
	target.receiver.Close()
	d.workspaceGitHandoffs.release(s, retireAt)
}

func (d *Daemon) publishWorkspaceGitHandoff(s *workspaceGitHandoffSession, target workspaceGitHandoffTarget) workspaceGitHandoffOutcome {
	if s.life.Err() != nil {
		return gitHandoffStreamFailure(s)
	}
	release, ok := d.localPathLocks.guardReviewPaths([]string{target.target.path, target.common})
	if !ok {
		return workspaceGitHandoffOutcome{state: protocol.WorkspaceGitHandoffFailed, err: errWorkspaceReceiveLocked}
	}
	defer release()
	if !d.environmentRuntimeOwnedHere(s.scope.binding.runtimeScope()) || !target.target.unchanged() {
		return workspaceGitHandoffOutcome{state: protocol.WorkspaceGitHandoffFailed, err: errWorkspaceGitHandoffScope}
	}
	common, err := localreview.GitHandoffCommonDirectory(s.life, target.request)
	if err != nil {
		if s.life.Err() != nil {
			return gitHandoffStreamFailure(s)
		}
		return workspaceGitHandoffOutcome{state: protocol.WorkspaceGitHandoffFailed, err: gitHandoffRepositoryError(err)}
	}
	info, err := os.Stat(common)
	if err != nil || common != target.common || !os.SameFile(target.commonInfo, info) {
		return workspaceGitHandoffOutcome{state: protocol.WorkspaceGitHandoffFailed, err: errWorkspaceGitHandoffScope}
	}
	if d.workspaceHandoffReceipts.root != "" {
		name := s.scope.receiptName(s.id)
		deadline, _ := s.life.Deadline()
		publication := workspaceGitHandoffRecoveryDeadline{ExpiresAt: deadline.Add(protocol.WorkspaceHandoffReceiptGrace).UTC()}
		if err := d.workspaceHandoffReceipts.save(gitHandoffPublicationName(name), publication); err != nil {
			return workspaceGitHandoffOutcome{state: protocol.WorkspaceGitHandoffFailed, err: errWorkspaceGitHandoffStorage}
		}
		target.request.PublicationID = strings.TrimSuffix(name, ".json")
	}
	if err := s.beginPublication(); err != nil {
		return gitHandoffStreamFailure(s)
	}
	artifact := localreview.GitHandoffArtifact{
		Path: target.file.file.Name(), Size: target.manifest.Size, SHA256: hex.EncodeToString(target.manifest.SHA256[:]),
	}
	ref, err := localreview.ImportGitHandoff(s.life, target.request, artifact)
	if err == nil {
		return workspaceGitHandoffOutcome{state: protocol.WorkspaceGitHandoffPublished, ref: ref}
	}
	if s.life.Err() != nil {
		return workspaceGitHandoffOutcome{state: protocol.WorkspaceGitHandoffUnknown, err: s.life.Err()}
	}
	return workspaceGitHandoffOutcome{state: protocol.WorkspaceGitHandoffFailed, err: gitHandoffRepositoryError(err)}
}
