package daemonws

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/stretchr/testify/require"
)

type mirrorSourceWaitContext struct {
	context.Context
	waiting chan struct{}
	once    sync.Once
}

func (c *mirrorSourceWaitContext) Done() <-chan struct{} {
	c.once.Do(func() { close(c.waiting) })
	return c.Context.Done()
}

func TestMirrorSourcesSharesConcurrentLookupAfterFirstCallerCancels(t *testing.T) {
	hub := NewHub()
	conn := dialMirrorTestConn(t, hub, ClientIdentity{DaemonID: "daemon", WorkspaceID: "ws", RuntimeIDs: []string{"rt"}})
	first, cancelFirst := context.WithCancel(t.Context())
	defer cancelFirst()
	firstResult := make(chan error, 1)
	go func() {
		_, err := hub.QueryMirrorSources(first, "ws", "rt", "daemon")
		firstResult <- err
	}()
	var frame protocol.Message
	require.NoError(t, conn.ReadJSON(&frame))
	var outstanding protocol.MirrorSourcesQuery
	require.NoError(t, json.Unmarshal(frame.Payload, &outstanding))

	secondDeadline, cancelSecond := context.WithTimeout(t.Context(), time.Second)
	defer cancelSecond()
	second := &mirrorSourceWaitContext{Context: secondDeadline, waiting: make(chan struct{})}
	secondResult := make(chan error, 1)
	go func() {
		response, err := hub.QueryMirrorSources(second, "ws", "rt", "daemon")
		if err == nil && (response.RequestID != outstanding.RequestID || len(response.Sources) != 1) {
			err = errors.New("did not share the first daemon query")
		}
		secondResult <- err
	}()
	select {
	case <-second.waiting:
	case <-secondDeadline.Done():
		t.Fatal("second caller did not start waiting")
	}
	cancelFirst()
	require.ErrorIs(t, <-firstResult, context.Canceled)
	response := protocol.MirrorSourcesResult{RuntimeEnvelope: outstanding.RuntimeEnvelope, Sources: []protocol.MirrorSourceDescriptor{
		testMirrorSource(protocol.MirrorSourcePhysical),
	}}
	require.NoError(t, conn.WriteJSON(protocol.Message{Type: protocol.EventMirrorSourcesResult, Payload: mustMarshalRaw(response)}))
	require.NoError(t, <-secondResult)
}

func TestMirrorSourcesQueryAuthenticatedRoundTrip(t *testing.T) {
	hub := NewHub()
	conn := dialMirrorTestConn(t, hub, ClientIdentity{DaemonID: "daemon", WorkspaceID: "ws", RuntimeIDs: []string{"rt"}})
	result := make(chan error, 1)
	go func() {
		response, err := hub.QueryMirrorSources(context.Background(), "ws", "rt", "daemon")
		if err == nil && (len(response.Sources) != 1 || response.Sources[0].Source.Kind != protocol.MirrorSourcePhysical) {
			err = errors.New("unexpected source catalog")
		}
		result <- err
	}()
	var frame protocol.Message
	if err := conn.ReadJSON(&frame); err != nil {
		t.Fatal(err)
	}
	var query protocol.MirrorSourcesQuery
	if err := json.Unmarshal(frame.Payload, &query); err != nil {
		t.Fatal(err)
	}
	response := protocol.MirrorSourcesResult{RuntimeEnvelope: query.RuntimeEnvelope}
	response.Sources = []protocol.MirrorSourceDescriptor{testMirrorSource(protocol.MirrorSourcePhysical)}
	if err := conn.WriteJSON(protocol.Message{Type: protocol.EventMirrorSourcesResult, Payload: mustMarshalRaw(response)}); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-result:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(time.Second):
		t.Fatal("no correlated mirror source result")
	}
}

func TestMirrorSourcesQueryWithoutReplyExpires(t *testing.T) {
	hub := NewHub()
	dialMirrorTestConn(t, hub, ClientIdentity{DaemonID: "daemon", WorkspaceID: "ws", RuntimeIDs: []string{"rt"}})
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	_, err := hub.QueryMirrorSources(ctx, "ws", "rt", "daemon")
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("got %v", err)
	}
	require.Eventually(t, func() bool {
		hub.mu.RLock()
		defer hub.mu.RUnlock()
		return len(hub.mirrorSourceLookups) == 0 && len(hub.runtimeQueriesPending) == 0
	}, time.Second, time.Millisecond)
}

func TestMirrorSourcesRejectsForeignAndStaleResults(t *testing.T) {
	hub := NewHub()
	conn := dialMirrorTestConn(t, hub, ClientIdentity{DaemonID: "daemon", WorkspaceID: "ws", RuntimeIDs: []string{"rt"}})
	foreign := dialMirrorTestConn(t, hub, ClientIdentity{DaemonID: "other", WorkspaceID: "ws", RuntimeIDs: []string{"rt"}})
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	done := make(chan error, 1)
	go func() {
		_, err := hub.QueryMirrorSources(ctx, "ws", "rt", "daemon")
		done <- err
	}()
	var frame protocol.Message
	if err := conn.ReadJSON(&frame); err != nil {
		t.Fatal(err)
	}
	var query protocol.MirrorSourcesQuery
	if err := json.Unmarshal(frame.Payload, &query); err != nil {
		t.Fatal(err)
	}
	response := protocol.MirrorSourcesResult{RuntimeEnvelope: query.RuntimeEnvelope}
	response.Sources = []protocol.MirrorSourceDescriptor{testMirrorSource(protocol.MirrorSourcePhysical)}
	if err := foreign.WriteJSON(protocol.Message{Type: protocol.EventMirrorSourcesResult, Payload: mustMarshalRaw(response)}); err != nil {
		t.Fatal(err)
	}
	response.DaemonGeneration = "stale"
	if err := conn.WriteJSON(protocol.Message{Type: protocol.EventMirrorSourcesResult, Payload: mustMarshalRaw(response)}); err != nil {
		t.Fatal(err)
	}
	if err := <-done; !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("forged mirror source result accepted: %v", err)
	}
}

func TestMirrorSourcesSupersededConnectionCannotCompleteQuery(t *testing.T) {
	hub := NewHub()
	identity := ClientIdentity{DaemonID: "daemon", WorkspaceID: "ws", RuntimeIDs: []string{"rt"}}
	old := dialMirrorTestConn(t, hub, identity)
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	done := make(chan error, 1)
	go func() {
		_, err := hub.QueryMirrorSources(ctx, "ws", "rt", "daemon")
		done <- err
	}()
	var frame protocol.Message
	if err := old.ReadJSON(&frame); err != nil {
		t.Fatal(err)
	}
	var query protocol.MirrorSourcesQuery
	if err := json.Unmarshal(frame.Payload, &query); err != nil {
		t.Fatal(err)
	}
	replacement := dialMirrorTestConn(t, hub, identity)
	response := protocol.MirrorSourcesResult{RuntimeEnvelope: query.RuntimeEnvelope}
	response.Sources = []protocol.MirrorSourceDescriptor{testMirrorSource(protocol.MirrorSourcePhysical)}
	if err := old.WriteJSON(protocol.Message{Type: protocol.EventMirrorSourcesResult, Payload: mustMarshalRaw(response)}); err != nil {
		t.Fatal(err)
	}
	fresh, cancelFresh := context.WithTimeout(t.Context(), time.Second)
	defer cancelFresh()
	freshResult := make(chan error, 1)
	go func() {
		result, err := hub.QueryMirrorSources(fresh, "ws", "rt", "daemon")
		if err == nil && result.DaemonGeneration == query.DaemonGeneration {
			err = errors.New("received a catalog from the replaced connection")
		}
		freshResult <- err
	}()
	require.NoError(t, replacement.ReadJSON(&frame))
	var current protocol.MirrorSourcesQuery
	require.NoError(t, json.Unmarshal(frame.Payload, &current))
	require.NotEqual(t, query.RequestID, current.RequestID)
	response.RuntimeEnvelope = current.RuntimeEnvelope
	require.NoError(t, replacement.WriteJSON(protocol.Message{Type: protocol.EventMirrorSourcesResult, Payload: mustMarshalRaw(response)}))
	require.NoError(t, <-freshResult)
	if err := <-done; !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("superseded mirror source result accepted: %v", err)
	}
}

func TestManagedMirrorControlReachesOriginalConnectionDuringOverlap(t *testing.T) {
	hub := NewHub()
	identity := ClientIdentity{DaemonID: "daemon", WorkspaceID: "ws", RuntimeIDs: []string{"rt"}}
	owner := dialMirrorTestConn(t, hub, identity)
	hub.mu.RLock()
	generation := hub.mirrorClientLocked("ws", "rt", "daemon").vscreenGeneration
	hub.mu.RUnlock()
	newer := dialMirrorTestConn(t, hub, identity)
	require.NoError(t, owner.SetReadDeadline(time.Now().Add(time.Second)))
	ctx, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()
	result := make(chan error, 1)
	go func() {
		catalog, err := hub.QueryMirrorSourcesForGeneration(ctx, "ws", "rt", "daemon", generation)
		if err == nil && (len(catalog.Sources) != 1 || catalog.Sources[0].Name != "owner display") {
			err = errors.New("accepted a catalog from the other daemon")
		}
		result <- err
	}()
	var frame protocol.Message
	require.NoError(t, owner.ReadJSON(&frame))
	require.Equal(t, protocol.EventMirrorSourcesQuery, frame.Type)
	var query protocol.MirrorSourcesQuery
	require.NoError(t, json.Unmarshal(frame.Payload, &query))
	require.Equal(t, generation, query.DaemonGeneration)
	respond := func(conn *websocket.Conn, name string) {
		source := testMirrorSource(protocol.MirrorSourcePhysical)
		source.Name = name
		require.NoError(t, conn.WriteJSON(protocol.Message{Type: protocol.EventMirrorSourcesResult, Payload: mustMarshalRaw(protocol.MirrorSourcesResult{
			RuntimeEnvelope: query.RuntimeEnvelope, Sources: []protocol.MirrorSourceDescriptor{source},
		})}))
	}
	respond(newer, "other display")
	respond(owner, "owner display")
	require.NoError(t, <-result)
	deadline := time.Now().Add(time.Minute)
	offer := protocol.MirrorOfferPayload{SessionID: "session", DaemonID: "daemon", WorkspaceID: "ws", RuntimeID: "rt", ViewerID: "viewer", UserID: "user",
		Offer: protocol.MirrorSessionDescription{Type: "offer", SDP: "v=0"}, ExpiresAt: deadline}
	renew := protocol.MirrorViewerRenewPayload{DaemonGeneration: generation, Grant: protocol.MirrorViewerGrant{WorkspaceID: "ws", RuntimeID: "rt", SessionID: "session"}}
	revoke := protocol.MirrorViewerRevokePayload{DaemonGeneration: generation, WorkspaceID: "ws", RuntimeID: "rt", SessionID: "session"}
	require.True(t, hub.SendManagedMirrorOffer("rt", generation, offer))
	require.True(t, hub.SendViewerRenew("daemon", renew))
	require.True(t, hub.SendViewerRevoke("daemon", revoke))
	for _, event := range []string{protocol.EventMirrorOffer, protocol.EventMirrorViewerRenew, protocol.EventMirrorViewerRevoke} {
		require.NoError(t, owner.ReadJSON(&frame))
		require.Equal(t, event, frame.Type)
	}
	require.NoError(t, owner.Close())
	require.Eventually(t, func() bool { return hub.RuntimeConnectionCount("rt") == 1 }, time.Second, time.Millisecond)
	_, err := hub.QueryMirrorSourcesForGeneration(t.Context(), "ws", "rt", "daemon", generation)
	require.ErrorIs(t, err, ErrMirrorGenerationUnavailable)
	require.False(t, hub.SendManagedMirrorOffer("rt", generation, offer))
	require.False(t, hub.SendViewerRenew("daemon", renew))
	require.False(t, hub.SendViewerRevoke("daemon", revoke))
	require.NoError(t, newer.SetReadDeadline(time.Now().Add(50*time.Millisecond)))
	require.Error(t, newer.ReadJSON(&frame), "bound controls must not reach the replacement socket")
}

func testMirrorSource(kind protocol.MirrorSourceKind) protocol.MirrorSourceDescriptor {
	binding := protocol.MirrorSourceBinding{
		Resource: protocol.ResourceKey{
			BackendIdentity: "https://multica.example",
			WorkspaceID:     "ws",
			RuntimeID:       "rt",
			UID:             501,
		},
		Source:      protocol.MirrorSource{Kind: kind, SourceID: string(kind)},
		NativeEpoch: "native",
		Generation:  "generation",
		Primary:     kind == protocol.MirrorSourcePhysical,
	}
	return protocol.MirrorSourceDescriptor{
		MirrorSourceBinding: binding,
		Name:                "Primary display",
		Width:               1920,
		Height:              1080,
		LogicalWidth:        1920,
		LogicalHeight:       1080,
		Scale:               1,
		GeometryRevision:    1,
	}
}

func dialMirrorTestConn(t *testing.T, hub *Hub, identity ClientIdentity) *websocket.Conn {
	t.Helper()
	conn := dialRPCTestConn(t, hub, identity)
	deadline := time.NewTimer(time.Second)
	defer deadline.Stop()
	poll := time.NewTicker(time.Millisecond)
	defer poll.Stop()
	for {
		hub.mu.RLock()
		registered := false
		for client := range hub.clients {
			if client.conn.RemoteAddr().String() == conn.LocalAddr().String() {
				registered = true
				break
			}
		}
		hub.mu.RUnlock()
		if registered {
			return conn
		}
		select {
		case <-deadline.C:
			t.Fatal("daemon socket was not registered in Hub")
		case <-poll.C:
		}
	}
}
