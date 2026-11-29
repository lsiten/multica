package daemon

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"sync"
	"sync/atomic"
	"time"

	"github.com/multica-ai/multica/server/pkg/protocol"
)

const (
	maxWorkspaceReceives = 8
	// Retaining receipts through the 30-minute transfer and the recovery window
	// allows four times as many completed sessions at the same admission rate.
	maxWorkspaceReceiveSessions = 512
)

type workspaceReceive struct {
	scope         workspaceReceiveScope
	id            string
	cancel        context.CancelFunc
	done          chan struct{}
	totalBytes    int64
	receivedBytes atomic.Int64

	mu       sync.Mutex
	receipt  protocol.WorkspaceTransferReceiveResult
	retireAt time.Time // Only accessed under the registry mutex.
}

func newWorkspaceReceive(scope workspaceReceiveScope, totalBytes int64, deadline time.Time, cancel context.CancelFunc, instance string) *workspaceReceive {
	var id string
	if instance == "" {
		id = rand.Text()
	} else {
		var nonce [24]byte
		rand.Read(nonce[:])
		id = protocol.WorkspaceDownloadSessionID(instance, hex.EncodeToString(nonce[:]))
	}
	return &workspaceReceive{
		scope: scope, id: id, cancel: cancel, done: make(chan struct{}), totalBytes: totalBytes,
		receipt: protocol.WorkspaceTransferReceiveResult{
			SessionID: id, State: protocol.WorkspaceTransferReceiving, ExpiresAt: deadline.UTC(),
		},
	}
}

func (s *workspaceReceive) status() *protocol.WorkspaceTransferReceiveResult {
	s.mu.Lock()
	defer s.mu.Unlock()
	receipt := s.receipt
	if receipt.State == protocol.WorkspaceTransferReceiving && s.totalBytes > 0 {
		receipt.Progress = &protocol.WorkspaceTransferProgress{ReceivedBytes: s.receivedBytes.Load(), TotalBytes: s.totalBytes}
	}
	return &receipt
}

func (s *workspaceReceive) stop(ctx context.Context) error {
	// Publication checks the same lock before crossing the commit point.
	// A cancel after commit receives the actual terminal result.
	s.mu.Lock()
	s.cancel()
	s.mu.Unlock()
	select {
	case <-s.done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// Active peers belong to the environment process. An absent terminal receipt
// after a restart cannot authorize a transfer retry.
type workspaceReceives struct {
	mu       sync.Mutex
	active   int
	sessions map[string]*workspaceReceive
}

func (r *workspaceReceives) reserve(session *workspaceReceive) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	now := time.Now()
	for id, previous := range r.sessions {
		if !previous.retireAt.IsZero() && !now.Before(previous.retireAt) {
			delete(r.sessions, id)
		}
	}
	if r.active >= maxWorkspaceReceives || len(r.sessions) >= maxWorkspaceReceiveSessions || r.sessions[session.id] != nil {
		return false
	}
	if r.sessions == nil {
		r.sessions = make(map[string]*workspaceReceive)
	}
	r.sessions[session.id] = session
	r.active++
	return true
}

func (r *workspaceReceives) find(scope workspaceReceiveScope, id string) *workspaceReceive {
	r.mu.Lock()
	defer r.mu.Unlock()
	session := r.sessions[id]
	if session == nil || session.scope != scope || (!session.retireAt.IsZero() && !time.Now().Before(session.retireAt)) {
		return nil
	}
	return session
}

func (r *workspaceReceives) release(session *workspaceReceive, retireAt time.Time) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.active--
	if retireAt.IsZero() {
		delete(r.sessions, session.id)
	} else {
		session.retireAt = retireAt
	}
}
