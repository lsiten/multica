package daemon

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/multica-ai/multica/server/internal/mirror"
	"github.com/multica-ai/multica/server/internal/workspacetransfer"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/pion/webrtc/v4"
)

const (
	workspaceDownloadOfferTTL     = 30 * time.Second
	workspaceDownloadStreamTTL    = 30 * time.Minute
	workspaceDownloadReceiptGrace = 5 * time.Second
	maxWorkspaceDownloads         = 8
)

var (
	errWorkspaceDownloadScope   = errors.New("workspace transfer scope unavailable")
	errWorkspaceDownloadCommand = errors.New("invalid workspace transfer command")
	errWorkspaceDownloadSession = errors.New("workspace transfer session unavailable")
	errWorkspaceDownloadBusy    = errors.New("workspace transfer capacity reached")
)

type workspaceDownloadScope struct {
	workspace, runtime, task, resource, actor string
	fileID, root, path, relativePath          string
	folderScope                               string
	folder                                    bool
}

type workspaceDownload struct {
	scope          workspaceDownloadScope
	life           context.Context
	cancel         context.CancelFunc
	done           chan struct{}
	answer         chan webrtc.SessionDescription
	expiresAt      time.Time
	answered       bool
	leaseExpiresAt time.Time
	leaseTimer     *time.Timer
}

type workspaceDownloads struct {
	mu       sync.Mutex
	sessions map[string]*workspaceDownload
}

func (d *Daemon) runWorkspaceDownload(ctx context.Context, command protocol.LocalReviewCommand) protocol.LocalReviewResult {
	result := protocol.LocalReviewResult{ClaimToken: command.ClaimToken}
	folder := protocol.IsWorkspaceFolderHandoffSourceAction(command.Action)
	if !d.environmentRuntimeOwnedHere(environmentOperationScope{WorkspaceID: command.WorkspaceID, RuntimeID: command.RuntimeID}) ||
		command.ActorID == "" || command.FileID == "" || (command.TaskID == "") == (command.ProjectResourceID == "") ||
		(folder && !d.environmentServiceOwner) {
		result.Error = errWorkspaceDownloadScope.Error()
		return result
	}
	scope := workspaceDownloadScope{
		workspace: command.WorkspaceID, runtime: command.RuntimeID, task: command.TaskID,
		resource: command.ProjectResourceID, actor: command.ActorID,
		fileID: command.FileID, root: command.DirectoryRoot, path: command.Path, relativePath: command.RelativePath, folder: folder,
	}
	if folder {
		if command.Environment != nil || command.WorkspaceTransferReceive != nil || command.FileOperation != nil ||
			command.FileOperationID != "" || command.WorkspaceLocalHandoff != nil || command.WorkspaceReviewPeer != nil {
			result.Error = errWorkspaceDownloadCommand.Error()
			return result
		}
		scope.folderScope = command.Scope
	}
	signal := command.WorkspaceTransfer
	var err error
	switch {
	case signal == nil || (folder && signal.LeaseExpiresAt != nil) ||
		(signal.RequireClaimantInstance && signal.ClaimantInstance == "") ||
		(signal.Resume != nil && (folder || command.Action != protocol.WorkspaceTransferOffer || !signal.Windowed || !signal.Resume.Valid())) ||
		(signal.Windowed && command.Action != protocol.WorkspaceTransferOffer && command.Action != protocol.WorkspaceFolderHandoffOffer):
		err = errWorkspaceDownloadCommand
	case (command.Action == protocol.WorkspaceTransferOffer || command.Action == protocol.WorkspaceFolderHandoffOffer) && signal.SessionID == "" && signal.SDP == nil:
		result.WorkspaceTransfer, err = d.offerWorkspaceDownload(ctx, command, scope)
	case (command.Action == protocol.WorkspaceTransferAnswer || command.Action == protocol.WorkspaceFolderHandoffAnswer) && signal.ICE == nil && signal.SDP != nil && signal.LeaseExpiresAt == nil:
		if len(signal.SDP.SDP) > protocol.MaxWorkspaceTransferSDPBytes || signal.SDP.Validate("answer") != nil {
			err = errWorkspaceDownloadCommand
		} else {
			err = d.workspaceDownloads.answer(scope, signal.SessionID, webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: signal.SDP.SDP})
		}
	case (command.Action == protocol.WorkspaceTransferCancel || command.Action == protocol.WorkspaceFolderHandoffCancel) && signal.ICE == nil && signal.SDP == nil && signal.LeaseExpiresAt == nil:
		err = d.workspaceDownloads.cancel(ctx, scope, signal.SessionID)
	case command.Action == protocol.WorkspaceTransferRenew && signal.ICE == nil && signal.SDP == nil && signal.LeaseExpiresAt != nil:
		err = d.workspaceDownloads.renew(ctx, scope, signal.SessionID, *signal.LeaseExpiresAt)
	default:
		err = errWorkspaceDownloadCommand
	}
	if err != nil {
		result.Error = err.Error()
	}
	return result
}

func (d *Daemon) offerWorkspaceDownload(ctx context.Context, command protocol.LocalReviewCommand, scope workspaceDownloadScope) (*protocol.WorkspaceTransferResult, error) {
	var nonce [24]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return nil, fmt.Errorf("allocate workspace transfer session: %w", err)
	}
	id := protocol.WorkspaceDownloadSessionID(command.WorkspaceTransfer.ClaimantInstance, hex.EncodeToString(nonce[:]))
	life, cancel := context.WithCancel(d.recoveryContext())
	session := &workspaceDownload{
		scope: scope, life: life, cancel: cancel, done: make(chan struct{}), answer: make(chan webrtc.SessionDescription, 1),
	}
	if !d.workspaceDownloads.reserve(id, session) {
		cancel()
		return nil, errWorkspaceDownloadBusy
	}
	handedOff := false
	defer func() {
		if !handedOff {
			d.workspaceDownloads.finish(id, session)
		}
	}()
	ctx, stop := context.WithTimeout(ctx, workspaceDownloadOfferTTL)
	defer stop()
	stopOnShutdown := context.AfterFunc(life, stop)
	defer stopOnShutdown()
	openSource := d.openWorkspaceDownload
	if scope.folder {
		openSource = d.openWorkspaceFolderHandoff
	}
	source, err := openSource(ctx, command)
	if err != nil {
		return nil, err
	}
	defer func() {
		if !handedOff {
			source.close()
		}
	}()
	var ice webrtc.Configuration
	if config := command.WorkspaceTransfer.ICE; config != nil {
		ice = mirror.ICEConfigFromProtocol(*config).Pion()
	}
	newOffer := workspacetransfer.NewOffer
	if scope.folder {
		newOffer = workspacetransfer.NewFolderOffer
	}
	sender, offer, err := newOffer(ctx, ice)
	if err != nil {
		return nil, errors.New("could not prepare workspace transfer offer")
	}
	if len(offer.SDP) > protocol.MaxWorkspaceTransferSDPBytes || ctx.Err() != nil {
		sender.Close()
		return nil, errors.New("workspace transfer offer unavailable")
	}
	now := time.Now()
	expiresAt := now.Add(workspaceDownloadOfferTTL)
	var leaseExpiresAt *time.Time
	d.workspaceDownloads.mu.Lock()
	if requested := command.WorkspaceTransfer.LeaseExpiresAt; requested != nil {
		deadline := boundWorkspaceDownloadLease(now, *requested)
		if !deadline.After(now) {
			d.workspaceDownloads.mu.Unlock()
			sender.Close()
			return nil, errWorkspaceDownloadSession
		}
		d.workspaceDownloads.armLease(session, deadline)
		if deadline.Before(expiresAt) {
			expiresAt = deadline
		}
		utc := deadline.UTC()
		leaseExpiresAt = &utc
	}
	session.expiresAt = expiresAt
	d.workspaceDownloads.mu.Unlock()
	windowed := command.WorkspaceTransfer.Windowed
	handedOff = true
	go func() {
		defer d.workspaceDownloads.finish(id, session)
		defer sender.Close()
		session.stream(life, workspaceDownloadStream{
			sender: sender, source: source, expiresAt: expiresAt, windowed: windowed,
		})
		// The source is closed. Retain the transport's capacity slot until its peer closes.
		session.cancel()
		close(session.done)
	}()
	return &protocol.WorkspaceTransferResult{
		SessionID: id, SDP: protocol.MirrorSessionDescription{Type: "offer", SDP: offer.SDP},
		Size: source.manifest.Size, SHA256: hex.EncodeToString(source.manifest.SHA256[:]), ExpiresAt: expiresAt.UTC(), LeaseExpiresAt: leaseExpiresAt,
		Windowed: windowed, Resumable: windowed && !scope.folder, ContentRevision: source.contentRevision, Resume: source.resume,
	}, nil
}

func (s *workspaceDownloads) reserve(id string, session *workspaceDownload) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.sessions) >= maxWorkspaceDownloads {
		return false
	}
	if s.sessions == nil {
		s.sessions = make(map[string]*workspaceDownload)
	}
	s.sessions[id] = session
	return true
}

func (s *workspaceDownloads) finish(id string, session *workspaceDownload) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if session.leaseTimer != nil {
		session.leaseTimer.Stop()
	}
	session.cancel()
	delete(s.sessions, id)
}

func (s *workspaceDownloads) answer(scope workspaceDownloadScope, id string, answer webrtc.SessionDescription) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	session := s.sessions[id]
	now := time.Now()
	if session == nil || session.scope != scope || session.answered || session.life.Err() != nil || !now.Before(session.expiresAt) ||
		(!session.leaseExpiresAt.IsZero() && !now.Before(session.leaseExpiresAt)) {
		return errWorkspaceDownloadSession
	}
	session.answered = true
	session.answer <- answer
	return nil
}

func (s *workspaceDownloads) cancel(ctx context.Context, scope workspaceDownloadScope, id string) error {
	s.mu.Lock()
	session := s.sessions[id]
	if session == nil || session.scope != scope {
		s.mu.Unlock()
		return errWorkspaceDownloadSession
	}
	session.cancel()
	s.mu.Unlock()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-session.done:
		return nil
	}
}

type workspaceDownloadStream struct {
	sender    *workspacetransfer.Sender
	source    workspaceDownloadSource
	expiresAt time.Time
	windowed  bool
}

func (s *workspaceDownload) stream(ctx context.Context, stream workspaceDownloadStream) {
	defer stream.source.close()
	timer := time.NewTimer(time.Until(stream.expiresAt))
	defer timer.Stop()
	select {
	case <-ctx.Done():
	case <-timer.C:
	case answer := <-s.answer:
		if err := stream.sender.ApplyAnswer(ctx, answer); err != nil {
			return
		}
		sending, stop := context.WithTimeout(ctx, workspaceDownloadStreamTTL)
		defer stop()
		send := stream.sender.Send
		if stream.windowed {
			send = stream.sender.SendWindowed
		}
		manifest := stream.source.manifest
		if stream.source.resume != nil {
			manifest = stream.source.suffix
		}
		if err := send(sending, workspacetransfer.Source{Manifest: manifest, Reader: stream.source.file}); err != nil {
			return
		}
		stream.source.close()
		// Leave SCTP up briefly so the receiver can observe its receipt being acknowledged.
		timer.Reset(workspaceDownloadReceiptGrace)
		select {
		case <-ctx.Done():
		case <-timer.C:
		}
	}
}
