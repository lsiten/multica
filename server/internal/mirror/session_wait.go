package mirror

import (
	"context"
	"errors"
	"strings"
	"time"
)

// ViewerSessionScope limits status reads to a session's workspace, runtime and user.
type ViewerSessionScope struct {
	SessionID   string
	WorkspaceID string
	RuntimeID   string
	UserID      string
}

// ViewerMetadata reads the authorized session's state. When maxWait is positive
// and the session is offered, it can wait for the answer or a terminal state.
// It never consumes SDP. The caller must recheck access if waited is true.
func (s *SessionStore) ViewerMetadata(ctx context.Context, scope ViewerSessionScope, maxWait time.Duration) (metadata SessionMetadata, waited bool, err error) {
	initial, done, untilExpiry, err := s.viewerSnapshot(ctx, scope, maxWait > 0)
	if err != nil || done == nil {
		return initial, false, err
	}
	timer := time.NewTimer(min(maxWait, untilExpiry))
	defer timer.Stop()
	select {
	case <-done:
	case <-timer.C:
	case <-ctx.Done():
		return SessionMetadata{}, true, contextError(ctx)
	}
	current, _, _, err := s.viewerSnapshot(ctx, scope, false)
	if errors.Is(err, ErrSessionNotFound) {
		// An observed session is removed only when its signaling TTL elapses.
		err = ErrSessionExpired
	}
	return current, true, err
}

func (s *SessionStore) viewerSnapshot(ctx context.Context, scope ViewerSessionScope, observe bool) (SessionMetadata, <-chan struct{}, time.Duration, error) {
	if err := contextError(ctx); err != nil {
		return SessionMetadata{}, nil, 0, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	stored, ok := s.items[strings.TrimSpace(scope.SessionID)]
	if !ok ||
		stored.metadata.UserID != scope.UserID ||
		stored.metadata.RuntimeID != scope.RuntimeID ||
		stored.metadata.WorkspaceID != scope.WorkspaceID {
		return SessionMetadata{}, nil, 0, ErrSessionNotFound
	}
	now := s.clock.Now()
	if s.deleteExpiredLocked(stored.metadata.ID, now) {
		return SessionMetadata{}, nil, 0, ErrSessionExpired
	}
	metadata := metadataFromSession(stored.metadata)
	if !observe || metadata.State != SessionStateOffered {
		return metadata, nil, 0, nil
	}
	if stored.stateChanged == nil {
		stored.stateChanged = make(chan struct{})
	}
	return metadata, stored.stateChanged, metadata.ExpiresAt.Sub(now), nil
}

// State and its notification channel are updated under the same store lock.
// Waiters share one channel and do not register themselves with the store.
func (s *storedSession) notifyStateChange() {
	if s.stateChanged != nil {
		close(s.stateChanged)
		s.stateChanged = nil
	}
}
