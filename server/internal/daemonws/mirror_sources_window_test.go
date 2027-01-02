package daemonws

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/stretchr/testify/require"
)

func TestMirrorSourcesIncludeWindowsSeparatesLookupAndNeverLeaksByDefault(t *testing.T) {
	hub := NewHub()
	conn := dialMirrorTestConn(t, hub, ClientIdentity{DaemonID: "daemon", WorkspaceID: "ws", RuntimeIDs: []string{"rt"}})

	type outcome struct {
		result protocol.MirrorSourcesResult
		err    error
	}
	defaultCh := make(chan outcome, 1)
	go func() {
		result, err := hub.QueryMirrorSources(t.Context(), "ws", "rt", "daemon")
		defaultCh <- outcome{result: result, err: err}
	}()

	readQuery := func() (protocol.MirrorSourcesQuery, map[string]any) {
		t.Helper()
		_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
		var frame protocol.Message
		require.NoError(t, conn.ReadJSON(&frame))
		require.Equal(t, protocol.EventMirrorSourcesQuery, frame.Type)
		var query protocol.MirrorSourcesQuery
		require.NoError(t, json.Unmarshal(frame.Payload, &query))
		var raw map[string]any
		require.NoError(t, json.Unmarshal(frame.Payload, &raw))
		return query, raw
	}

	display := testMirrorSource(protocol.MirrorSourcePhysical)
	window := testMirrorSource(protocol.MirrorSourceWindow)
	window.Source.SourceID = "window:opaque-99"
	window.Primary = false
	window.Name = "Window 99"

	defaultQuery, rawDefault := readQuery()
	require.NotContains(t, rawDefault, "include_windows")

	windowsCh := make(chan outcome, 1)
	go func() {
		result, err := hub.QueryMirrorSourcesWithWindows(t.Context(), "ws", "rt", "daemon", true)
		windowsCh <- outcome{result: result, err: err}
	}()
	windowQuery, rawWindow := readQuery()
	require.True(t, windowQuery.IncludeWindows)
	require.Equal(t, true, rawWindow["include_windows"])
	require.NotEqual(t, defaultQuery.RequestID, windowQuery.RequestID, "include_windows=true must not share display lookup")

	// Even when a misbehaving daemon returns windows to a default query, default callers never see them.
	reply := func(query protocol.MirrorSourcesQuery, sources ...protocol.MirrorSourceDescriptor) {
		t.Helper()
		payload, err := json.Marshal(protocol.MirrorSourcesResult{RuntimeEnvelope: query.RuntimeEnvelope, Sources: sources})
		require.NoError(t, err)
		require.NoError(t, conn.WriteJSON(protocol.Message{Type: protocol.EventMirrorSourcesResult, Payload: payload}))
	}
	reply(windowQuery, display, window)
	windowOut := <-windowsCh
	require.NoError(t, windowOut.err)
	require.Len(t, windowOut.result.Sources, 2)

	reply(defaultQuery, display, window)
	defaultOut := <-defaultCh
	require.NoError(t, defaultOut.err)
	require.Len(t, defaultOut.result.Sources, 1)
	require.Equal(t, protocol.MirrorSourcePhysical, defaultOut.result.Sources[0].Source.Kind)
}

func TestMirrorSourcesForGenerationNeverRequestsWindowsByDefault(t *testing.T) {
	hub := NewHub()
	identity := ClientIdentity{DaemonID: "daemon", WorkspaceID: "ws", RuntimeIDs: []string{"rt"}}
	conn := dialMirrorTestConn(t, hub, identity)
	hub.mu.RLock()
	generation := hub.mirrorClientLocked("ws", "rt", "daemon").vscreenGeneration
	hub.mu.RUnlock()

	resultCh := make(chan error, 1)
	go func() {
		result, err := hub.QueryMirrorSourcesForGeneration(t.Context(), "ws", "rt", "daemon", generation)
		if err == nil && len(result.Sources) != 1 {
			t.Errorf("generation query leaked windows: %+v", result.Sources)
		}
		resultCh <- err
	}()

	var frame protocol.Message
	require.NoError(t, conn.ReadJSON(&frame))
	var query protocol.MirrorSourcesQuery
	require.NoError(t, json.Unmarshal(frame.Payload, &query))
	require.False(t, query.IncludeWindows)

	display := testMirrorSource(protocol.MirrorSourcePhysical)
	window := testMirrorSource(protocol.MirrorSourceWindow)
	window.Source.SourceID = "window:opaque-100"
	window.Primary = false
	raw, err := json.Marshal(protocol.MirrorSourcesResult{RuntimeEnvelope: query.RuntimeEnvelope, Sources: []protocol.MirrorSourceDescriptor{display, window}})
	require.NoError(t, err)
	require.NoError(t, conn.WriteJSON(protocol.Message{Type: protocol.EventMirrorSourcesResult, Payload: raw}))
	require.NoError(t, <-resultCh)
}
