package daemon

import (
	"context"
	"time"

	"github.com/multica-ai/multica/server/pkg/protocol"
)

func boundWorkspaceDownloadLease(now, deadline time.Time) time.Time {
	return now.Add(min(deadline.Sub(now), protocol.WorkspaceDownloadLeaseTTL))
}

// armLease replaces the timer while holding the sessions lock. A previous
// callback may already be waiting for the lock and must leave a renewal intact.
func (s *workspaceDownloads) armLease(session *workspaceDownload, deadline time.Time) {
	if session.leaseTimer != nil {
		session.leaseTimer.Stop()
	}
	session.leaseExpiresAt = deadline
	session.leaseTimer = time.AfterFunc(time.Until(deadline), func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		if session.leaseExpiresAt.Equal(deadline) {
			session.cancel()
		}
	})
}

func (s *workspaceDownloads) renew(ctx context.Context, scope workspaceDownloadScope, id string, requested time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	now := time.Now()
	session := s.sessions[id]
	if session == nil || session.scope != scope || !session.answered || session.life.Err() != nil || !now.Before(session.leaseExpiresAt) {
		return errWorkspaceDownloadSession
	}
	deadline := boundWorkspaceDownloadLease(now, requested)
	if !deadline.After(now) {
		return errWorkspaceDownloadSession
	}
	if deadline.After(session.leaseExpiresAt) {
		s.armLease(session, deadline)
	}
	return nil
}
