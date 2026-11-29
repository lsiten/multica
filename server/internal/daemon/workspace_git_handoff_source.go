package daemon

import (
	"context"
	"os"
	"time"

	"github.com/multica-ai/multica/server/internal/daemon/localreview"
	"github.com/multica-ai/multica/server/internal/workspacetransfer"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/pion/webrtc/v4"
)

func (d *Daemon) startWorkspaceGitHandoffSource(ctx context.Context, scope workspaceGitHandoffScope, ice webrtc.Configuration, windowed bool, instance string) (*protocol.WorkspaceGitHandoffResult, error) {
	s, err := d.workspaceGitHandoffs.reserve(d.recoveryContext(), scope, gitHandoffSourceRole, 0, instance)
	if err != nil {
		return nil, err
	}
	started := false
	defer func() {
		if !started {
			d.workspaceGitHandoffs.release(s, time.Time{})
		}
	}()
	prepare, cancel := context.WithTimeout(ctx, workspaceDownloadOfferTTL)
	defer cancel()
	stopOnShutdown := context.AfterFunc(s.life, cancel)
	defer stopOnShutdown()

	target, err := d.resolveWorkspaceReviewPeerTarget(prepare, scope.binding)
	if err != nil {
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
	artifact, err := localreview.ExportGitHandoff(prepare, scope.repository(target.path), file.dir)
	if err != nil {
		return nil, gitHandoffRepositoryError(err)
	}
	manifest, err := gitHandoffManifest(&artifact.Size, artifact.SHA256)
	if err != nil {
		return nil, err
	}
	file.file, err = os.Open(artifact.Path)
	if err != nil {
		return nil, errWorkspaceGitHandoffStorage
	}
	sender, offer, err := workspacetransfer.NewOffer(prepare, ice)
	if err != nil {
		return nil, errWorkspaceGitHandoffOffer
	}
	sdp := &protocol.MirrorSessionDescription{Type: "offer", SDP: offer.SDP}
	if !gitHandoffDescription(sdp, "offer") || prepare.Err() != nil || !target.unchanged() {
		sender.Close()
		return nil, errWorkspaceGitHandoffOffer
	}

	deadline := time.Now().Add(workspaceDownloadOfferTTL)
	s.setState(protocol.WorkspaceGitHandoffOffered, deadline)
	response := s.status()
	response.SDP, response.Size, response.SHA256 = sdp, &artifact.Size, artifact.SHA256
	response.Windowed = windowed
	started = true
	go d.sendWorkspaceGitHandoff(s, workspaceGitHandoffSource{sender: sender, file: file, manifest: manifest, deadline: deadline, windowed: windowed})
	return response, nil
}

type workspaceGitHandoffSource struct {
	sender   *workspacetransfer.Sender
	file     workspaceGitHandoffFile
	manifest workspacetransfer.Manifest
	deadline time.Time
	windowed bool
}

func (d *Daemon) sendWorkspaceGitHandoff(s *workspaceGitHandoffSession, source workspaceGitHandoffSource) {
	outcome := d.streamWorkspaceGitHandoff(s, source)
	if err := source.file.remove(); err != nil && outcome.state != protocol.WorkspaceGitHandoffStaged {
		outcome = workspaceGitHandoffOutcome{state: protocol.WorkspaceGitHandoffFailed, err: errWorkspaceGitHandoffStorage}
	}
	retireAt := d.completeWorkspaceGitHandoff(s, outcome)
	source.sender.Close()
	d.workspaceGitHandoffs.release(s, retireAt)
}

func (d *Daemon) streamWorkspaceGitHandoff(s *workspaceGitHandoffSession, source workspaceGitHandoffSource) workspaceGitHandoffOutcome {
	timer := time.NewTimer(time.Until(source.deadline))
	defer timer.Stop()
	var answer webrtc.SessionDescription
	select {
	case <-s.life.Done():
		return gitHandoffStreamFailure(s)
	case answer = <-s.answer:
	case <-timer.C:
		// An answer accepted just before expiry can already be queued.
		select {
		case answer = <-s.answer:
		default:
			return workspaceGitHandoffOutcome{state: protocol.WorkspaceGitHandoffFailed, err: errWorkspaceGitHandoffSession}
		}
	}
	if err := source.sender.ApplyAnswer(s.life, answer); err != nil {
		return gitHandoffStreamFailure(s)
	}
	if !d.environmentRuntimeOwnedHere(s.scope.binding.runtimeScope()) {
		return workspaceGitHandoffOutcome{state: protocol.WorkspaceGitHandoffFailed, err: errWorkspaceGitHandoffScope}
	}
	send := source.sender.Send
	if source.windowed {
		send = source.sender.SendWindowed
	}
	if err := send(s.life, workspacetransfer.Source{Manifest: source.manifest, Reader: source.file.file}); err != nil {
		return gitHandoffStreamFailure(s)
	}
	// Match the file-transfer transport's drain interval so an acknowledged
	// SCTP response can settle before the source closes the peer.
	timer.Reset(workspaceDownloadReceiptGrace)
	select {
	case <-s.life.Done():
	case <-timer.C:
	}
	return workspaceGitHandoffOutcome{state: protocol.WorkspaceGitHandoffStaged}
}
