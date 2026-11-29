package daemon

import (
	"context"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/pion/webrtc/v4"
)

const (
	workspaceGitHandoffLifetime    = 30 * time.Minute
	maxActiveWorkspaceGitHandoffs  = 8
	maxWorkspaceGitHandoffReceipts = 512
)

type workspaceGitHandoffRole uint8

const (
	gitHandoffSourceRole workspaceGitHandoffRole = iota + 1
	gitHandoffTargetRole
)

type workspaceGitHandoffSession struct {
	scope         workspaceGitHandoffScope
	role          workspaceGitHandoffRole
	id            string
	life          context.Context
	cancel        context.CancelFunc
	done          chan struct{}
	answer        chan webrtc.SessionDescription
	totalBytes    int64
	receivedBytes atomic.Int64

	mu         sync.Mutex
	receipt    protocol.WorkspaceGitHandoffResult
	publishing bool
	retireAt   time.Time // Registry lock.
}

type workspaceGitHandoffs struct {
	mu       sync.Mutex
	active   int
	sessions map[string]*workspaceGitHandoffSession
}

func (r *workspaceGitHandoffs) reserve(ctx context.Context, scope workspaceGitHandoffScope, role workspaceGitHandoffRole, totalBytes int64, instance string) (*workspaceGitHandoffSession, error) {
	nonce, err := uuid.NewRandom()
	if err != nil {
		return nil, errWorkspaceGitHandoffBusy
	}
	id := protocol.WorkspaceGitHandoffSessionID(instance, nonce)
	r.mu.Lock()
	defer r.mu.Unlock()
	now := time.Now()
	for key, session := range r.sessions {
		if !session.retireAt.IsZero() && !now.Before(session.retireAt) {
			delete(r.sessions, key)
			continue
		}
		if session.scope.selection.TransferID == scope.selection.TransferID && session.role == role {
			return nil, errWorkspaceGitHandoffBusy
		}
	}
	if r.active >= maxActiveWorkspaceGitHandoffs || len(r.sessions) >= maxWorkspaceGitHandoffReceipts || r.sessions[id] != nil {
		return nil, errWorkspaceGitHandoffBusy
	}
	life, cancel := context.WithTimeout(ctx, workspaceGitHandoffLifetime)
	deadline, _ := life.Deadline()
	s := &workspaceGitHandoffSession{
		scope: scope, role: role, id: id, life: life, cancel: cancel,
		done: make(chan struct{}), answer: make(chan webrtc.SessionDescription, 1),
		totalBytes: totalBytes,
		receipt:    protocol.WorkspaceGitHandoffResult{SessionID: id, ExpiresAt: deadline.UTC()},
	}
	if r.sessions == nil {
		r.sessions = make(map[string]*workspaceGitHandoffSession)
	}
	r.sessions[s.id] = s
	r.active++
	return s, nil
}

func (r *workspaceGitHandoffs) release(s *workspaceGitHandoffSession, retireAt time.Time) {
	s.cancel()
	r.mu.Lock()
	defer r.mu.Unlock()
	r.active--
	if retireAt.IsZero() {
		delete(r.sessions, s.id)
	} else {
		s.retireAt = retireAt
	}
}

func (r *workspaceGitHandoffs) find(scope workspaceGitHandoffScope, role workspaceGitHandoffRole, id string) *workspaceGitHandoffSession {
	r.mu.Lock()
	defer r.mu.Unlock()
	s := r.sessions[id]
	if s == nil || s.scope != scope || s.role != role || (!s.retireAt.IsZero() && !time.Now().Before(s.retireAt)) {
		return nil
	}
	return s
}

func (s *workspaceGitHandoffSession) status() *protocol.WorkspaceGitHandoffResult {
	s.mu.Lock()
	defer s.mu.Unlock()
	copy := s.receipt
	if copy.State == protocol.WorkspaceGitHandoffReceiving && s.totalBytes > 0 {
		copy.Progress = &protocol.WorkspaceTransferProgress{ReceivedBytes: s.receivedBytes.Load(), TotalBytes: s.totalBytes}
	}
	return &copy
}

func (s *workspaceGitHandoffSession) setState(state protocol.WorkspaceGitHandoffState, expiresAt time.Time) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.receipt.State = state
	s.receipt.ExpiresAt = expiresAt.UTC()
}

func (s *workspaceGitHandoffSession) acceptAnswer(answer webrtc.SessionDescription) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.life.Err() != nil || s.receipt.State != protocol.WorkspaceGitHandoffOffered || !time.Now().Before(s.receipt.ExpiresAt) {
		return errWorkspaceGitHandoffSession
	}
	deadline, _ := s.life.Deadline()
	s.receipt.State, s.receipt.ExpiresAt = protocol.WorkspaceGitHandoffSending, deadline.UTC()
	s.answer <- answer
	return nil
}

func (s *workspaceGitHandoffSession) beginPublication() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.life.Err(); err != nil {
		return err
	}
	s.publishing = true
	return nil
}

func (s *workspaceGitHandoffSession) stop(ctx context.Context) error {
	s.mu.Lock()
	if !s.publishing {
		s.cancel()
	}
	s.mu.Unlock()
	select {
	case <-s.done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

type workspaceGitHandoffOutcome struct {
	state protocol.WorkspaceGitHandoffState
	ref   string
	err   error
}

func (d *Daemon) completeWorkspaceGitHandoff(s *workspaceGitHandoffSession, outcome workspaceGitHandoffOutcome) time.Time {
	retireAt := time.Now().Add(protocol.WorkspaceHandoffReceiptGrace).UTC()
	s.mu.Lock()
	if recoveryEnd := s.receipt.ExpiresAt.Add(protocol.WorkspaceHandoffReceiptGrace); s.role == gitHandoffTargetRole && recoveryEnd.After(retireAt) {
		retireAt = recoveryEnd
	}
	s.receipt.State, s.receipt.IsolatedRef, s.receipt.ExpiresAt = outcome.state, outcome.ref, retireAt
	if outcome.err != nil {
		s.receipt.Error = outcome.err.Error()
	}
	if s.role == gitHandoffTargetRole {
		d.persistWorkspaceHandoffReceipt(s.scope.receiptName(s.id), s.receipt)
	}
	s.mu.Unlock()
	s.cancel()
	// Reconciliation waits for the disk result, while the registry holds the transport slot until ICE closes.
	close(s.done)
	return retireAt
}

func gitHandoffStreamFailure(session *workspaceGitHandoffSession) workspaceGitHandoffOutcome {
	if session.life.Err() == context.Canceled {
		return workspaceGitHandoffOutcome{state: protocol.WorkspaceGitHandoffCanceled}
	}
	return workspaceGitHandoffOutcome{state: protocol.WorkspaceGitHandoffFailed, err: errWorkspaceGitHandoffContent}
}
