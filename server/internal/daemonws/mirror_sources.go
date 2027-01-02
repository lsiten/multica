package daemonws

import (
	"context"
	"encoding/json"
	"errors"
	"slices"

	"github.com/multica-ai/multica/server/pkg/protocol"
)

var (
	ErrMirrorUnavailable           = errors.New("mirror: daemon unavailable")
	ErrMirrorGenerationUnavailable = errors.New("mirror: owner connection unavailable")
	ErrMirrorCapacity              = errors.New("mirror: request capacity reached")
)

type mirrorSourceLookupKey struct {
	workspaceID, runtimeID string
	connection             *client
	pinned                 bool
	includeWindows         bool
}

type mirrorSourceLookup struct {
	cancel  context.CancelFunc
	done    chan struct{}
	waiters int
	raw     json.RawMessage
	err     error
}

func (h *Hub) mirrorClientLocked(workspaceID, runtimeID, daemonID string) *client {
	return h.mirrorClientForGenerationLocked(workspaceID, runtimeID, daemonID, "")
}

func (h *Hub) mirrorClientForGenerationLocked(workspaceID, runtimeID, daemonID, generation string) *client {
	var newest *client
	for c := range h.byRuntime[runtimeID] {
		if c.identity.DaemonID == daemonID && c.identity.AllowsWorkspace(workspaceID) &&
			(generation == "" || c.vscreenGeneration == generation) &&
			c.allowsRuntime(runtimeID) && (newest == nil || c.registeredAt.After(newest.registeredAt)) {
			newest = c
		}
	}
	return newest
}

// QueryMirrorSources waits at most five seconds for this runtime's current
// daemon to report its authorized read-only display sources. It never returns windows.
func (h *Hub) QueryMirrorSources(ctx context.Context, workspaceID, runtimeID, daemonID string) (protocol.MirrorSourcesResult, error) {
	return h.queryMirrorSources(ctx, workspaceID, runtimeID, daemonID, "", false)
}

// QueryMirrorSourcesWithWindows explicitly opts into window sources alongside displays.
func (h *Hub) QueryMirrorSourcesWithWindows(ctx context.Context, workspaceID, runtimeID, daemonID string, includeWindows bool) (protocol.MirrorSourcesResult, error) {
	return h.queryMirrorSources(ctx, workspaceID, runtimeID, daemonID, "", includeWindows)
}

func (h *Hub) QueryMirrorSourcesForGeneration(ctx context.Context, workspaceID, runtimeID, daemonID, generation string) (protocol.MirrorSourcesResult, error) {
	return h.QueryMirrorSourcesForGenerationWithWindows(ctx, workspaceID, runtimeID, daemonID, generation, false)
}

func (h *Hub) QueryMirrorSourcesForGenerationWithWindows(ctx context.Context, workspaceID, runtimeID, daemonID, generation string, includeWindows bool) (protocol.MirrorSourcesResult, error) {
	if generation == "" {
		return protocol.MirrorSourcesResult{}, ErrMirrorGenerationUnavailable
	}
	return h.queryMirrorSources(ctx, workspaceID, runtimeID, daemonID, generation, includeWindows)
}

func (h *Hub) queryMirrorSources(ctx context.Context, workspaceID, runtimeID, daemonID, generation string, includeWindows bool) (protocol.MirrorSourcesResult, error) {
	raw, err := h.readMirrorSources(ctx, workspaceID, runtimeID, daemonID, generation, includeWindows)
	if err != nil {
		return protocol.MirrorSourcesResult{}, err
	}
	var result protocol.MirrorSourcesResult
	if err := json.Unmarshal(raw, &result); err != nil {
		return protocol.MirrorSourcesResult{}, err
	}
	if err := result.Validate(); err != nil {
		return protocol.MirrorSourcesResult{}, err
	}
	if !includeWindows && result.Reason == "" {
		result.Sources = slices.DeleteFunc(result.Sources, func(source protocol.MirrorSourceDescriptor) bool {
			return source.Source.Kind == protocol.MirrorSourceWindow
		})
		if len(result.Sources) == 0 {
			return protocol.MirrorSourcesResult{}, protocol.ErrInvalidMirrorContract
		}
	}
	return result, nil
}

func (h *Hub) readMirrorSources(ctx context.Context, workspaceID, runtimeID, daemonID, generation string, includeWindows bool) (json.RawMessage, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	h.mu.Lock()
	connection := h.mirrorClientForGenerationLocked(workspaceID, runtimeID, daemonID, generation)
	if connection == nil {
		h.mu.Unlock()
		if generation != "" {
			return nil, ErrMirrorGenerationUnavailable
		}
		return nil, ErrMirrorUnavailable
	}
	key := mirrorSourceLookupKey{workspaceID: workspaceID, runtimeID: runtimeID, connection: connection, pinned: generation != "", includeWindows: includeWindows}
	lookup := h.mirrorSourceLookups[key]
	if lookup == nil {
		if len(h.mirrorSourceLookups) >= maxRuntimeQueries {
			h.mu.Unlock()
			return nil, ErrMirrorCapacity
		}
		if h.mirrorSourceLookups == nil {
			h.mirrorSourceLookups = make(map[mirrorSourceLookupKey]*mirrorSourceLookup)
		}
		run, cancel := context.WithCancel(context.WithoutCancel(ctx))
		lookup = &mirrorSourceLookup{cancel: cancel, done: make(chan struct{})}
		h.mirrorSourceLookups[key] = lookup
		go h.runMirrorSourceLookup(run, key, lookup)
	}
	lookup.waiters++
	h.mu.Unlock()

	select {
	case <-lookup.done:
		return lookup.raw, lookup.err
	case <-ctx.Done():
		h.mu.Lock()
		lookup.waiters--
		if lookup.waiters == 0 && h.mirrorSourceLookups[key] == lookup {
			delete(h.mirrorSourceLookups, key)
			lookup.cancel()
		}
		h.mu.Unlock()
		return nil, ctx.Err()
	}
}

func (h *Hub) runMirrorSourceLookup(ctx context.Context, key mirrorSourceLookupKey, lookup *mirrorSourceLookup) {
	defer lookup.cancel()
	lookup.raw, lookup.err = h.queryRuntime(ctx, runtimeQuery{
		workspaceID: key.workspaceID,
		runtimeID:   key.runtimeID,
		daemonID:    key.connection.identity.DaemonID,
		connection:  key.connection,
		pinned:      key.pinned,
		event:       protocol.EventMirrorSourcesQuery,
		resultEvent: protocol.EventMirrorSourcesResult,
		payload: func(envelope protocol.RuntimeEnvelope) (json.RawMessage, error) {
			return json.Marshal(protocol.MirrorSourcesQuery{RuntimeEnvelope: envelope, IncludeWindows: key.includeWindows})
		},
	})
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.mirrorSourceLookups[key] == lookup {
		delete(h.mirrorSourceLookups, key)
	}
	close(lookup.done)
}
