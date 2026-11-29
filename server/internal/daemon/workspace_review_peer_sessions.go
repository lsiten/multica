package daemon

import (
	"context"
	"crypto/rand"
	"sync"
	"time"

	"github.com/google/uuid"
)

const maxWorkspaceReviewPeers = 16

type workspaceReviewSession struct {
	id        uuid.UUID
	scope     workspaceReviewPeerScope
	life      context.Context
	cancel    context.CancelFunc
	cursorKey [32]byte
	git       workspaceReviewGitState
	repos     workspaceReviewRepositorySnapshot

	// The target is set at admission and immutable thereafter.
	target workspaceReviewPeerTarget

	// The registry lock guards the timer and the lease deadline.
	timer     *time.Timer
	expiresAt time.Time
}

type workspaceReviewPeers struct {
	mu       sync.Mutex
	sessions map[uuid.UUID]*workspaceReviewSession
}

func newWorkspaceReviewSession(ctx context.Context, scope workspaceReviewPeerScope) (*workspaceReviewSession, error) {
	id, err := uuid.NewRandom()
	if err != nil {
		return nil, err
	}
	session := &workspaceReviewSession{id: id, scope: scope}
	if _, err := rand.Read(session.cursorKey[:]); err != nil {
		return nil, err
	}
	session.life, session.cancel = context.WithTimeout(ctx, workspaceReviewPeerLifetime)
	return session, nil
}

func (p *workspaceReviewPeers) reserve(session *workspaceReviewSession) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if len(p.sessions) >= maxWorkspaceReviewPeers {
		return false
	}
	if p.sessions == nil {
		p.sessions = make(map[uuid.UUID]*workspaceReviewSession)
	}
	p.sessions[session.id] = session
	return true
}

func (p *workspaceReviewPeers) admit(session *workspaceReviewSession, target workspaceReviewPeerTarget) (time.Time, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.sessions[session.id] != session || session.life.Err() != nil {
		return time.Time{}, errWorkspaceReviewPeerScope
	}
	session.target = target
	session.expiresAt = workspaceReviewLeaseDeadline(session)
	session.timer = time.AfterFunc(time.Until(session.expiresAt), func() {
		p.mu.Lock()
		defer p.mu.Unlock()
		if p.sessions[session.id] == session && !time.Now().Before(session.expiresAt) {
			p.revokeLocked(session)
		}
	})
	return session.expiresAt.UTC(), nil
}

func (p *workspaceReviewPeers) refresh(session *workspaceReviewSession) (time.Time, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.activeLocked(session) {
		return time.Time{}, errWorkspaceReviewPeerScope
	}
	session.expiresAt = workspaceReviewLeaseDeadline(session)
	session.timer.Reset(time.Until(session.expiresAt))
	return session.expiresAt.UTC(), nil
}

func workspaceReviewLeaseDeadline(session *workspaceReviewSession) time.Time {
	deadline, _ := session.life.Deadline()
	proposed := time.Now().Add(workspaceReviewPeerLease)
	if proposed.Before(deadline) {
		return proposed
	}
	return deadline
}

func (p *workspaceReviewPeers) find(id uuid.UUID, scope workspaceReviewPeerScope) *workspaceReviewSession {
	p.mu.Lock()
	defer p.mu.Unlock()
	session := p.sessions[id]
	if session == nil || session.scope != scope || !p.activeLocked(session) {
		return nil
	}
	return session
}

func (p *workspaceReviewPeers) close(id uuid.UUID, scope workspaceReviewPeerScope) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	session := p.sessions[id]
	if session == nil {
		// Transport shutdown may release the slot before the close command arrives.
		return nil
	}
	if session.scope != scope {
		return errWorkspaceReviewPeerScope
	}
	p.revokeLocked(session)
	return nil
}

func (p *workspaceReviewPeers) active(session *workspaceReviewSession) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.activeLocked(session)
}

func (p *workspaceReviewPeers) activeLocked(session *workspaceReviewSession) bool {
	return p.sessions[session.id] == session && session.timer != nil && session.life.Err() == nil && time.Now().Before(session.expiresAt)
}

func (p *workspaceReviewPeers) revoke(session *workspaceReviewSession) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.sessions[session.id] == session {
		p.revokeLocked(session)
	}
}

func (p *workspaceReviewPeers) revokeLocked(session *workspaceReviewSession) {
	session.cancel()
	if session.timer != nil {
		session.timer.Stop()
	}
}

func (p *workspaceReviewPeers) release(session *workspaceReviewSession) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.sessions[session.id] == session {
		delete(p.sessions, session.id)
	}
}
