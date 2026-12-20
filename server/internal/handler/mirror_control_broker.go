package handler

import (
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/multica-ai/multica/server/pkg/protocol"
)

const (
	mirrorControlIdleTimeout = 2 * time.Minute
	mirrorControlMaxLease    = 30 * time.Minute
	mirrorControlRequestTTL  = 10 * time.Minute
)

// Lease snapshots share this lock so HTTP requests can overlap on the network
// without allowing two moves to race at the daemon.
type mirrorMoveOrder struct {
	dispatch sync.Mutex
	mu       sync.Mutex
	latest   map[uuid.UUID]uint64
	scroll   map[uuid.UUID]mirrorScrollPosition
}

type mirrorScrollPosition struct {
	batch  uint64
	source protocol.MirrorSource
	x, y   float64
	dx, dy int
}

// A scroll batch reports cumulative wheel lines at a fixed pointer. Called
// with dispatch held after lockCurrent, so a newer sample can safely subsume
// lost or superseded samples. Retain only the latest batch per admitted stream.
func (o *mirrorMoveOrder) scrollDelta(stream uuid.UUID, batch uint64, input *protocol.AgentDesktopControlInput) bool {
	last := o.scroll[stream]
	next := mirrorScrollPosition{batch: batch, source: input.Source, x: *input.X, y: *input.Y, dx: input.DX, dy: input.DY}
	if batch < last.batch {
		return false
	}
	if batch == last.batch {
		if last.source != next.source || last.x != next.x || last.y != next.y {
			return false
		}
		input.DX -= last.dx
		input.DY -= last.dy
		if input.Validate() != nil {
			return false
		}
	}
	if o.scroll == nil {
		o.scroll = make(map[uuid.UUID]mirrorScrollPosition)
	}
	// An unconfirmed daemon call must not be replayed by the next sample.
	o.scroll[stream] = next
	return true
}

func (o *mirrorMoveOrder) record(stream uuid.UUID, seq uint64) (fresh, full bool) {
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.latest[stream] >= seq {
		return false, false
	}
	// A browser creates one stream per mounted controller. Bound retained
	// stream IDs even if a client sends a new ID with each sample.
	if _, exists := o.latest[stream]; !exists && len(o.latest) >= 64 {
		return false, true
	}
	o.latest[stream] = seq
	return true, false
}

// Check again after waiting for the previous daemon call. A newer sample
// may have arrived while this one was waiting.
func (o *mirrorMoveOrder) lockCurrent(stream uuid.UUID, seq uint64) bool {
	o.dispatch.Lock()
	o.mu.Lock()
	current := o.latest[stream] == seq
	o.mu.Unlock()
	if !current {
		o.dispatch.Unlock()
	}
	return current
}

type mirrorControlLease struct {
	moves       *mirrorMoveOrder
	ID          string
	SessionID   string
	WorkspaceID string
	RuntimeID   string
	DaemonID    string
	UserID      string
	StartedAt   time.Time
	LastActive  time.Time
}

type mirrorControlRequest struct {
	ID          string
	SessionID   string
	WorkspaceID string
	RuntimeID   string
	UserID      string
	CreatedAt   time.Time
}

type mirrorControlStatus struct {
	State       string
	Lease       *mirrorControlLease
	Request     *mirrorControlRequest
	RequestedBy string
}

type mirrorControlBroker struct {
	mu       sync.Mutex
	active   map[string]*mirrorControlLease
	requests map[string]*mirrorControlRequest
}

func newMirrorControlBroker() *mirrorControlBroker {
	return &mirrorControlBroker{
		active:   make(map[string]*mirrorControlLease),
		requests: make(map[string]*mirrorControlRequest),
	}
}

func (b *mirrorControlBroker) status(runtimeID, userID, sessionID string, canApprove bool, now time.Time) mirrorControlStatus {
	b.mu.Lock()
	defer b.mu.Unlock()
	lease := b.active[runtimeID]
	if lease != nil && mirrorControlExpired(lease, now) {
		delete(b.active, runtimeID)
		copy := *lease
		return mirrorControlStatus{State: "ended", Lease: &copy}
	}
	if lease != nil {
		state := "other_controller"
		if lease.UserID == userID && lease.SessionID == sessionID {
			state = "controlling"
		}
		copy := *lease
		return mirrorControlStatus{State: state, Lease: &copy}
	}
	request := b.requestForRuntime(runtimeID, now)
	if request == nil {
		return mirrorControlStatus{State: "view_only"}
	}
	copy := *request
	if request.UserID == userID && request.SessionID == sessionID {
		return mirrorControlStatus{State: "waiting_for_approval", Request: &copy}
	}
	if canApprove {
		return mirrorControlStatus{State: "approval_pending", Request: &copy, RequestedBy: request.UserID}
	}
	return mirrorControlStatus{State: "other_controller", Request: &copy}
}

func (b *mirrorControlBroker) request(
	runtimeID, workspaceID, userID, sessionID string,
	now time.Time,
) mirrorControlStatus {
	b.mu.Lock()
	defer b.mu.Unlock()
	lease := b.active[runtimeID]
	if lease != nil && !mirrorControlExpired(lease, now) {
		copy := *lease
		state := "other_controller"
		if lease.UserID == userID && lease.SessionID == sessionID {
			state = "controlling"
		}
		return mirrorControlStatus{State: state, Lease: &copy}
	}
	delete(b.active, runtimeID)
	for _, request := range b.requests {
		if request.RuntimeID == runtimeID && !requestExpired(request, now) {
			copy := *request
			state := "other_controller"
			if request.UserID == userID && request.SessionID == sessionID {
				state = "waiting_for_approval"
			}
			return mirrorControlStatus{State: state, Request: &copy}
		}
	}
	request := &mirrorControlRequest{
		SessionID:   sessionID,
		ID:          "mcr-" + uuid.NewString(),
		WorkspaceID: workspaceID,
		RuntimeID:   runtimeID,
		UserID:      userID,
		CreatedAt:   now,
	}
	b.requests[request.ID] = request
	copy := *request
	return mirrorControlStatus{State: "waiting_for_approval", Request: &copy}
}

func (b *mirrorControlBroker) pending(
	runtimeID, requestID string,
	now time.Time,
) (*mirrorControlRequest, bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	request := b.requests[requestID]
	if request == nil || request.RuntimeID != runtimeID {
		return nil, false
	}
	if requestExpired(request, now) {
		delete(b.requests, requestID)
		return nil, false
	}
	copy := *request
	return &copy, true
}

func (b *mirrorControlBroker) activate(
	request *mirrorControlRequest,
	daemonID, controlID string,
	now time.Time,
) (*mirrorControlLease, bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if request.ID != "" {
		pending := b.requests[request.ID]
		if pending == nil || *pending != *request || requestExpired(pending, now) {
			return nil, false
		}
	} else if b.requestForRuntime(request.RuntimeID, now) != nil {
		return nil, false
	}
	if b.active[request.RuntimeID] != nil {
		return nil, false
	}
	delete(b.requests, request.ID)
	lease := &mirrorControlLease{
		moves:       &mirrorMoveOrder{latest: make(map[uuid.UUID]uint64)},
		ID:          controlID,
		SessionID:   request.SessionID,
		WorkspaceID: request.WorkspaceID,
		RuntimeID:   request.RuntimeID,
		DaemonID:    daemonID,
		UserID:      request.UserID,
		StartedAt:   now,
		LastActive:  now,
	}
	b.active[request.RuntimeID] = lease
	copy := *lease
	return &copy, true
}

func (b *mirrorControlBroker) activateDirect(
	workspaceID, runtimeID, daemonID, userID, controlID, sessionID string,
	now time.Time,
) (*mirrorControlLease, bool) {
	return b.activate(&mirrorControlRequest{
		SessionID:   sessionID,
		WorkspaceID: workspaceID,
		RuntimeID:   runtimeID,
		UserID:      userID,
		CreatedAt:   now,
	}, daemonID, controlID, now)
}

func (b *mirrorControlBroker) deny(runtimeID, requestID string, now time.Time) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	request := b.requests[requestID]
	if request == nil || request.RuntimeID != runtimeID {
		return false
	}
	delete(b.requests, requestID)
	return !requestExpired(request, now)
}

func (b *mirrorControlBroker) cancelRequest(runtimeID, userID, sessionID string) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	for id, request := range b.requests {
		if request.RuntimeID == runtimeID && request.UserID == userID && request.SessionID == sessionID {
			delete(b.requests, id)
			return true
		}
	}
	return false
}

func (b *mirrorControlBroker) withdraw(runtimeID, userID, sessionID, expected string) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	request := b.requests[expected]
	if request == nil || request.RuntimeID != runtimeID || request.UserID != userID || request.SessionID != sessionID {
		return false
	}
	delete(b.requests, expected)
	return true
}

func (b *mirrorControlBroker) release(runtimeID, userID, sessionID, expected string, now time.Time) *mirrorControlLease {
	b.mu.Lock()
	defer b.mu.Unlock()
	lease := b.active[runtimeID]
	if expected == "" || lease == nil || lease.ID != expected || lease.UserID != userID ||
		lease.SessionID != sessionID || mirrorControlExpired(lease, now) {
		return nil
	}
	delete(b.active, runtimeID)
	copy := *lease
	return &copy
}

func (b *mirrorControlBroker) touch(runtimeID, userID, sessionID, controlID string, now time.Time) (*mirrorControlLease, bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	lease := b.active[runtimeID]
	if lease == nil || lease.UserID != userID || lease.SessionID != sessionID || ((sessionID != "" || controlID != "") && lease.ID != controlID) {
		return nil, false
	}
	if mirrorControlExpired(lease, now) {
		delete(b.active, runtimeID)
		return nil, false
	}
	lease.LastActive = now
	copy := *lease
	return &copy, true
}

// A manager can only end the lease they reviewed. Compare under the broker
// lock so a stale screen cannot release a newer controller's lease.
func (b *mirrorControlBroker) takeBack(runtimeID, expected string, now time.Time) *mirrorControlLease {
	b.mu.Lock()
	defer b.mu.Unlock()
	lease := b.active[runtimeID]
	if expected == "" || lease == nil || lease.ID != expected || mirrorControlExpired(lease, now) {
		return nil
	}
	delete(b.active, runtimeID)
	copy := *lease
	return &copy
}

// Revoking a native viewer ends every capability bound to that session.
// Client-issued release requests must use release or takeBack instead.
func (b *mirrorControlBroker) end(runtimeID, userID, sessionID string) *mirrorControlLease {
	b.mu.Lock()
	defer b.mu.Unlock()
	lease := b.active[runtimeID]
	if lease == nil || userID == "" || sessionID == "" || lease.UserID != userID || lease.SessionID != sessionID {
		return nil
	}
	delete(b.active, runtimeID)
	copy := *lease
	return &copy
}

func (b *mirrorControlBroker) requestForRuntime(runtimeID string, now time.Time) *mirrorControlRequest {
	for id, request := range b.requests {
		if request.RuntimeID != runtimeID {
			continue
		}
		if requestExpired(request, now) {
			delete(b.requests, id)
			continue
		}
		return request
	}
	return nil
}

func mirrorControlExpired(lease *mirrorControlLease, now time.Time) bool {
	return now.Sub(lease.LastActive) >= mirrorControlIdleTimeout ||
		now.Sub(lease.StartedAt) >= mirrorControlMaxLease
}

func requestExpired(request *mirrorControlRequest, now time.Time) bool {
	return now.Sub(request.CreatedAt) >= mirrorControlRequestTTL
}
