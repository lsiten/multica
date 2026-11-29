package daemonws

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"time"

	"github.com/google/uuid"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

type runtimeQueryPending struct {
	client    *client
	pinned    bool
	envelope  protocol.RuntimeEnvelope
	event     string
	result    chan json.RawMessage
	progress  chan protocol.TestDeviceActionProgress
	expiresAt time.Time
}

type runtimeQuery struct {
	workspaceID string
	runtimeID   string
	daemonID    string
	connection  *client
	pinned      bool
	event       string
	resultEvent string
	timeout     time.Duration
	payload     func(protocol.RuntimeEnvelope) (json.RawMessage, error)
	progress    func(protocol.TestDeviceActionProgress)
}

const maxRuntimeQueries = 1024

func (h *Hub) pruneRuntimeQueriesLocked(now time.Time) {
	for id, pending := range h.runtimeQueriesPending {
		if now.After(pending.expiresAt) {
			delete(h.runtimeQueriesPending, id)
		}
	}
}

func (h *Hub) queryRuntime(ctx context.Context, query runtimeQuery) (json.RawMessage, error) {
	timeout := query.timeout
	if timeout <= 0 {
		timeout = 5 * time.Second
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	h.mu.Lock()
	h.pruneRuntimeQueriesLocked(time.Now())
	generation := ""
	if query.pinned && query.connection != nil {
		generation = query.connection.vscreenGeneration
	}
	client := h.mirrorClientForGenerationLocked(query.workspaceID, query.runtimeID, query.daemonID, generation)
	if client == nil || (query.connection != nil && client != query.connection) {
		h.mu.Unlock()
		return nil, ErrMirrorUnavailable
	}
	if len(h.runtimeQueriesPending) >= maxRuntimeQueries {
		h.mu.Unlock()
		return nil, ErrMirrorCapacity
	}
	envelope := protocol.RuntimeEnvelope{
		WorkspaceID:      query.workspaceID,
		RuntimeID:        query.runtimeID,
		DaemonGeneration: client.vscreenGeneration,
		RequestID:        uuid.NewString(),
	}
	payload, err := query.payload(envelope)
	if err != nil {
		h.mu.Unlock()
		return nil, err
	}
	pending := &runtimeQueryPending{
		client:    client,
		pinned:    query.pinned,
		envelope:  envelope,
		event:     query.resultEvent,
		result:    make(chan json.RawMessage, 1),
		expiresAt: time.Now().Add(timeout),
	}
	if query.progress != nil {
		pending.progress = make(chan protocol.TestDeviceActionProgress, 9)
	}
	if h.runtimeQueriesPending == nil {
		h.runtimeQueriesPending = make(map[string]*runtimeQueryPending)
	}
	h.runtimeQueriesPending[envelope.RequestID] = pending
	h.mu.Unlock()
	defer func() {
		h.mu.Lock()
		delete(h.runtimeQueriesPending, envelope.RequestID)
		h.mu.Unlock()
	}()
	frame := protocol.Message{Type: query.event, Payload: payload}
	if !client.trySend(mustMarshalRaw(frame)) {
		return nil, ErrMirrorUnavailable
	}
	for {
		select {
		case result := <-pending.result:
			return result, nil
		case progress := <-pending.progress:
			query.progress(progress)
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-client.ctx.Done():
			return nil, ErrMirrorUnavailable
		}
	}
}

func (c *client) handleRuntimeQueryProgress(raw json.RawMessage) {
	var progress protocol.TestDeviceActionProgress
	if len(raw) > base64.StdEncoding.EncodedLen(protocol.MaxTestDeviceScreenshotBytes)+4096 || json.Unmarshal(raw, &progress) != nil {
		return
	}
	h := c.hub
	h.mu.Lock()
	defer h.mu.Unlock()
	pending := h.runtimeQueriesPending[progress.RequestID]
	if pending == nil || pending.progress == nil || pending.client != c ||
		pending.event != protocol.EventTestDeviceActionResult || pending.envelope != progress.RuntimeEnvelope ||
		time.Now().After(pending.expiresAt) ||
		h.mirrorClientLocked(progress.WorkspaceID, progress.RuntimeID, c.identity.DaemonID) != c {
		return
	}
	select {
	case pending.progress <- progress:
	default:
	}
}

func (c *client) handleRuntimeQueryResult(raw json.RawMessage, event string) {
	limit := 256 * 1024
	if event == protocol.EventTestDeviceActionResult {
		limit = base64.StdEncoding.EncodedLen(protocol.MaxTestDeviceScreenshotBytes) + 4*1024
	}
	if len(raw) > limit {
		return
	}
	var envelope protocol.RuntimeEnvelope
	if json.Unmarshal(raw, &envelope) != nil {
		return
	}
	h := c.hub
	h.mu.Lock()
	defer h.mu.Unlock()
	pending := h.runtimeQueriesPending[envelope.RequestID]
	if pending == nil || pending.client != c || pending.event != event ||
		pending.envelope != envelope || time.Now().After(pending.expiresAt) {
		return
	}
	generation := ""
	if pending.pinned {
		generation = envelope.DaemonGeneration
	}
	if h.mirrorClientForGenerationLocked(envelope.WorkspaceID, envelope.RuntimeID, c.identity.DaemonID, generation) != c {
		return
	}
	select {
	case pending.result <- raw:
	default:
	}
}
