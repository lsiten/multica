package applicationgateway

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log/slog"
	"net"
	"sync"
	"time"

	"github.com/gorilla/websocket"
	"github.com/hashicorp/yamux"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

// ErrOffline means the request has no authenticated runtime data-channel owner.
var ErrOffline = errors.New("application runtime data channel is offline")

var (
	ErrOverloaded    = errors.New("application runtime stream capacity exhausted")
	ErrAttachTimeout = errors.New("application runtime did not attach the requested stream")
)

type control struct {
	connection  *websocket.Conn
	queue       chan protocol.ApplicationTunnelRequest
	closed      chan struct{}
	epoch       string
	workspaceID string
	multiplex   *yamux.Session
}

type pendingStream struct {
	runtimeID   string
	workspaceID string
	endpointID  string
	token       string
	epoch       string
	attached    chan *Stream
	revoked     chan struct{}
	stream      net.Conn
	cancel      context.CancelFunc
}

// Hub owns local runtime channels and tears down all streams when an endpoint is revoked.
type Hub struct {
	mu           sync.Mutex
	controls     map[string]*control
	streams      map[string]*pendingStream
	streamCounts map[string]int
	cluster      *cluster
	observeStage func(stage, outcome string, elapsed time.Duration)
	disconnected map[string]time.Time
}

// NewHub creates an empty broker; registration is authenticated by the handler boundary.
func NewHub() *Hub {
	return &Hub{controls: map[string]*control{}, streams: map[string]*pendingStream{}, streamCounts: map[string]int{}}
}

// ObserveStages installs gateway timing metrics before the hub starts serving.
func (h *Hub) ObserveStages(observer func(stage, outcome string, elapsed time.Duration)) {
	h.observeStage = observer
	if observer != nil {
		h.disconnected = make(map[string]time.Time)
	}
}

func randomToken() (string, error) {
	var token [32]byte
	if _, err := rand.Read(token[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(token[:]), nil
}

// Connected reports transport availability separately from application health.
func (h *Hub) Connected(runtimeID string) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	_, exists := h.controls[runtimeID]
	return exists
}

// Control serves one runtime's dedicated outbound control connection.
func (h *Hub) Control(ctx context.Context, runtimeID string, connection *websocket.Conn) error {
	return h.control(ctx, runtimeID, "", connection)
}

// MultiplexControl binds the negotiated carrier to the authenticated runtime and workspace.
func (h *Hub) MultiplexControl(ctx context.Context, runtimeID, workspaceID string, connection *websocket.Conn) error {
	return h.control(ctx, runtimeID, workspaceID, connection)
}

func (h *Hub) control(ctx context.Context, runtimeID, workspaceID string, connection *websocket.Conn) error {
	epoch, err := randomToken()
	if err != nil {
		return err
	}
	defer connection.Close()
	c := &control{connection: connection, queue: make(chan protocol.ApplicationTunnelRequest, 32), closed: make(chan struct{}), epoch: epoch}
	var multiplexDone <-chan struct{}
	if workspaceID != "" {
		multiplex, err := newMultiplexServer(connection)
		if err != nil {
			return err
		}
		defer multiplex.Close()
		multiplexDone = multiplex.CloseChan()
		c.multiplex = multiplex
		c.workspaceID = workspaceID
		c.queue = nil
	}
	if h.cluster != nil {
		if err := h.cluster.register(ctx, runtimeID, epoch); err != nil {
			connection.Close()
			return err
		}
	}
	h.mu.Lock()
	previous := h.controls[runtimeID]
	disconnectedAt := h.disconnected[runtimeID]
	delete(h.disconnected, runtimeID)
	h.controls[runtimeID] = c
	h.mu.Unlock()
	if !disconnectedAt.IsZero() {
		if downtime := time.Since(disconnectedAt); downtime <= 5*time.Minute {
			h.observeStage("same_node_reconnect", "ok", downtime)
		}
	}
	if previous != nil {
		previous.connection.Close()
	}
	defer func() {
		if h.cluster != nil {
			releaseCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
			defer cancel()
			if err := h.cluster.release(releaseCtx, runtimeID, epoch); err != nil {
				slog.Debug("application runtime lease will expire after gateway shutdown", "runtime_id", runtimeID)
			}
		}
		connection.Close()
		h.mu.Lock()
		if h.controls[runtimeID] == c {
			delete(h.controls, runtimeID)
			if h.disconnected != nil {
				if len(h.disconnected) >= 4096 {
					for id := range h.disconnected {
						delete(h.disconnected, id)
						break
					}
				}
				h.disconnected[runtimeID] = time.Now()
			}
		}
		close(c.closed)
		toClose := []net.Conn{}
		for _, pending := range h.streams {
			if pending.runtimeID == runtimeID && pending.epoch == epoch {
				if pending.cancel != nil {
					pending.cancel()
				}
				if pending.stream != nil {
					toClose = append(toClose, pending.stream)
				}
			}
		}
		h.mu.Unlock()
		for _, stream := range toClose {
			stream.Close()
		}
	}()
	var readerDone <-chan error
	if c.multiplex == nil {
		readerDone = listenApplicationControl(connection)
	}
	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case err := <-readerDone:
			return err
		case <-multiplexDone:
			return ErrOffline
		case request := <-c.queue:
			if h.cluster != nil {
				owner, err := h.cluster.runtimeOwner(ctx, runtimeID)
				if err != nil || owner.Origin != h.cluster.origin || owner.Epoch != c.epoch {
					return ErrOffline
				}
			}
			connection.SetWriteDeadline(time.Now().Add(5 * time.Second))
			if err = connection.WriteJSON(request); err != nil {
				return err
			}
		case <-ticker.C:
			if h.cluster != nil {
				leaseCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
				err := h.cluster.renew(leaseCtx, runtimeID, epoch)
				cancel()
				if err != nil {
					return err
				}
			}
			if c.multiplex == nil {
				if err = connection.WriteControl(websocket.PingMessage, nil, time.Now().Add(5*time.Second)); err != nil {
					return err
				}
			}
		}
	}
}

func listenApplicationControl(connection *websocket.Conn) <-chan error {
	connection.SetReadLimit(1024)
	connection.SetReadDeadline(time.Now().Add(45 * time.Second))
	connection.SetPongHandler(func(string) error { return connection.SetReadDeadline(time.Now().Add(45 * time.Second)) })
	readerDone := make(chan error, 1)
	go func() {
		for {
			if _, _, err := connection.ReadMessage(); err != nil {
				readerDone <- err
				return
			}
		}
	}()
	return readerDone
}

// Open asks the owning runtime for an exact, server-authorized endpoint or log stream.
func (h *Hub) Open(ctx context.Context, request protocol.ApplicationTunnelRequest) (net.Conn, error) {
	if h.cluster != nil {
		return h.remoteOpen(ctx, request)
	}
	return h.openLocal(ctx, request, "")
}

func (h *Hub) openLocal(ctx context.Context, request protocol.ApplicationTunnelRequest, expectedEpoch string) (net.Conn, error) {
	if h.cluster != nil && expectedEpoch == "" {
		owner, err := h.cluster.runtimeOwner(ctx, request.RuntimeID)
		if err != nil {
			return nil, err
		}
		if owner.Origin != h.cluster.origin {
			return nil, ErrOffline
		}
		expectedEpoch = owner.Epoch
	}
	id, err := randomToken()
	if err != nil {
		return nil, err
	}
	h.mu.Lock()
	c := h.controls[request.RuntimeID]
	if c == nil || expectedEpoch != "" && c.epoch != expectedEpoch || c.multiplex != nil && c.workspaceID != request.WorkspaceID {
		h.mu.Unlock()
		return nil, ErrOffline
	}
	if h.streamCounts[request.RuntimeID] >= maxRuntimeStreams {
		h.mu.Unlock()
		return nil, ErrOverloaded
	}
	pending := &pendingStream{runtimeID: request.RuntimeID, workspaceID: request.WorkspaceID, endpointID: request.EndpointID, epoch: c.epoch, revoked: make(chan struct{})}
	if c.multiplex != nil {
		openCtx, cancel := context.WithCancel(ctx)
		pending.cancel = cancel
		h.streams[id] = pending
		h.streamCounts[request.RuntimeID]++
		h.mu.Unlock()
		defer cancel()
		return h.openLocalMultiplex(openCtx, id, request, c, pending)
	}
	token, err := randomToken()
	if err != nil {
		h.mu.Unlock()
		return nil, err
	}
	pending.token = token
	pending.attached = make(chan *Stream, 1)
	h.streams[id] = pending
	h.streamCounts[request.RuntimeID]++
	h.mu.Unlock()
	if h.cluster != nil {
		value, encodeErr := json.Marshal(owner{Origin: h.cluster.origin, Epoch: c.epoch})
		if encodeErr != nil {
			return nil, encodeErr
		}
		if err := h.cluster.redis.Set(ctx, streamOwnerKey(id), value, 20*time.Second).Err(); err != nil {
			h.mu.Lock()
			h.removeStreamLocked(id)
			h.mu.Unlock()
			return nil, err
		}
	}
	request.StreamID = id
	request.Token = token
	remove := func() {
		h.mu.Lock()
		h.removeStreamLocked(id)
		stream := pending.stream
		h.mu.Unlock()
		if stream != nil {
			stream.Close()
		}
	}
	select {
	case c.queue <- request:
	case <-ctx.Done():
		remove()
		return nil, ctx.Err()
	case <-c.closed:
		remove()
		return nil, ErrOffline
	default:
		remove()
		return nil, ErrOverloaded
	}
	timer := time.NewTimer(15 * time.Second)
	defer timer.Stop()
	select {
	case stream := <-pending.attached:
		return stream, nil
	case <-ctx.Done():
		remove()
		return nil, ctx.Err()
	case <-c.closed:
		remove()
		return nil, ErrOffline
	case <-timer.C:
		remove()
		return nil, ErrAttachTimeout
	case <-pending.revoked:
		remove()
		return nil, errors.New("application endpoint was revoked")
	}
}

func (h *Hub) openLocalMultiplex(ctx context.Context, id string, request protocol.ApplicationTunnelRequest, c *control, pending *pendingStream) (net.Conn, error) {
	remove := func() {
		h.mu.Lock()
		h.removeStreamLocked(id)
		h.mu.Unlock()
	}
	stream, originDial, err := openMultiplexStream(ctx, c.multiplex, request, remove)
	if h.observeStage != nil && originDial > 0 {
		outcome := "ok"
		if errors.Is(err, ErrOriginUnavailable) {
			outcome = "origin_unreachable"
		}
		h.observeStage("origin_dial", outcome, originDial)
	}
	if err != nil {
		remove()
		return nil, err
	}
	if h.cluster != nil {
		current, err := h.cluster.runtimeOwner(ctx, request.RuntimeID)
		if err != nil || current.Origin != h.cluster.origin || current.Epoch != c.epoch {
			stream.Close()
			return nil, ErrOffline
		}
	}
	h.mu.Lock()
	active := h.streams[id] == pending && h.controls[request.RuntimeID] == c && ctx.Err() == nil
	if active {
		pending.stream = stream
	}
	h.mu.Unlock()
	if !active {
		stream.Close()
		return nil, ErrOffline
	}
	return stream, nil
}

func (h *Hub) removeStreamLocked(id string) {
	pending := h.streams[id]
	if pending == nil {
		return
	}
	delete(h.streams, id)
	if h.streamCounts[pending.runtimeID] > 1 {
		h.streamCounts[pending.runtimeID]--
	} else {
		delete(h.streamCounts, pending.runtimeID)
	}
}

// Attach consumes a one-use stream credential bound to the current control connection epoch.
func (h *Hub) Attach(runtimeID, workspaceID, id, token string, connection *websocket.Conn) (*Stream, error) {
	var expectedEpoch string
	if h.cluster != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		owner, err := h.cluster.runtimeOwner(ctx, runtimeID)
		if err != nil || owner.Origin != h.cluster.origin {
			return nil, ErrOffline
		}
		expectedEpoch = owner.Epoch
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	pending := h.streams[id]
	c := h.controls[runtimeID]
	if pending == nil || c == nil || expectedEpoch != "" && c.epoch != expectedEpoch || pending.stream != nil || pending.runtimeID != runtimeID || pending.workspaceID != workspaceID || pending.epoch != c.epoch || pending.token == "" || len(token) != len(pending.token) || subtle.ConstantTimeCompare([]byte(token), []byte(pending.token)) != 1 {
		return nil, errors.New("application stream credential is invalid or expired")
	}
	stream := NewStream(connection, func() { h.mu.Lock(); h.removeStreamLocked(id); h.mu.Unlock() })
	pending.stream = stream
	pending.token = ""
	pending.attached <- stream
	return stream, nil
}

// Revoke closes attached streams immediately; waiting opens can no longer authenticate.
func (h *Hub) Revoke(endpointID string) {
	h.revokeStreams(endpointID, "")
	h.publishRevocation("endpoint", endpointID)
}

// DisconnectRuntime closes service streams and the removed runtime's control channel.
func (h *Hub) DisconnectRuntime(runtimeID string) {
	h.revokeStreams("", runtimeID)
	h.publishRevocation("runtime", runtimeID)
}

func (h *Hub) revokeStreams(endpointID, runtimeID string) {
	h.mu.Lock()
	var connection *websocket.Conn
	if runtimeID != "" && h.controls[runtimeID] != nil {
		connection = h.controls[runtimeID].connection
	}
	toClose := []net.Conn{}
	for id, pending := range h.streams {
		if runtimeID != "" && pending.runtimeID == runtimeID || runtimeID == "" && pending.endpointID == endpointID {
			h.removeStreamLocked(id)
			if pending.cancel != nil {
				pending.cancel()
			}
			if pending.revoked != nil {
				close(pending.revoked)
			}
			if pending.stream != nil {
				toClose = append(toClose, pending.stream)
			}
		}
	}
	h.mu.Unlock()
	for _, stream := range toClose {
		stream.Close()
	}
	if connection != nil {
		connection.Close()
	}
}

// Close tears down all local channels when the owning server shuts down.
func (h *Hub) Close() {
	h.mu.Lock()
	connections := make([]*websocket.Conn, 0, len(h.controls))
	for _, control := range h.controls {
		connections = append(connections, control.connection)
	}
	streams := make([]net.Conn, 0, len(h.streams))
	for id, pending := range h.streams {
		h.removeStreamLocked(id)
		if pending.cancel != nil {
			pending.cancel()
		}
		if pending.revoked != nil {
			close(pending.revoked)
		}
		if pending.stream != nil {
			streams = append(streams, pending.stream)
		}
	}
	h.mu.Unlock()
	for _, stream := range streams {
		stream.Close()
	}
	for _, connection := range connections {
		connection.Close()
	}
}
