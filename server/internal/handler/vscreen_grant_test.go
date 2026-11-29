package handler

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/gorilla/websocket"
	"github.com/multica-ai/multica/server/internal/auth"
	"github.com/multica-ai/multica/server/internal/daemonws"
	"github.com/multica-ai/multica/server/internal/middleware"
	"github.com/multica-ai/multica/server/internal/mirror"
	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

func TestVscreenManagedViewerRenewAndMemberRevocation(t *testing.T) {
	for _, version := range []int{1, 2} {
		t.Run(fmt.Sprintf("v%d", version), func(t *testing.T) { testVscreenManagedViewerRenewal(t, version, "") })
	}
}

func TestVscreenManagedViewerRenewAfterControlReconnect(t *testing.T) {
	t.Run("same source", func(t *testing.T) { testVscreenManagedViewerRenewal(t, 2, "native") })
	t.Run("different native epoch", func(t *testing.T) { testVscreenManagedViewerRenewal(t, 2, "replacement") })
}

func TestVscreenManagedViewerKeepsOriginalControlDuringOverlap(t *testing.T) {
	testVscreenManagedViewerRenewal(t, 2, "overlap")
}

func testVscreenManagedViewerRenewal(t *testing.T, version int, replacementEpoch string) {
	// Given: a public runtime, signed viewer JWT, and real daemon WebSocket.
	const daemonID = "vscreen-grant-daemon"
	runtimeID := dbfx.Runtime(t, "Vscreen grant", testutil.Cols{"workspace_id": testWorkspaceID, "owner_id": testUserID, "daemon_id": daemonID, "provider": "vscreen-grant", "device_info": "test", "visibility": "public", "status": "online", "metadata": testutil.Raw(`'{"capabilities":["mirror-viewer-grant-v1","screen-mirror-video-v2"]}'::jsonb`)})
	userID := createSecondWorkspaceMember(t)
	h := *testHandler
	h.DaemonHub = daemonws.NewHub()
	h.MirrorGrants = mirror.NewViewerGrantStore()
	h.MirrorSessions = mirror.NewSessionStore(mirror.SessionStoreOptions{})
	identity := daemonws.ClientIdentity{DaemonID: daemonID, UserID: testUserID, WorkspaceID: testWorkspaceID, RuntimeIDs: []string{runtimeID}}
	conn := connectMirrorViewerDaemon(t, &h, identity)
	frames := make(chan protocol.Message, 8)
	daemonErrors := make(chan error, 2)
	dropSourceQuery := make(chan struct{}, 1)
	droppedSourceQuery := make(chan struct{}, 1)
	unavailableSourceQuery := make(chan struct{}, 1)
	serveCatalog := func(conn *websocket.Conn, nativeEpoch string) {
		for {
			var frame protocol.Message
			if err := conn.ReadJSON(&frame); err != nil {
				daemonErrors <- err
				return
			}
			if frame.Type != protocol.EventMirrorSourcesQuery {
				frames <- frame
				continue
			}
			select {
			case <-dropSourceQuery:
				droppedSourceQuery <- struct{}{}
				continue
			default:
			}
			var query protocol.MirrorSourcesQuery
			if err := json.Unmarshal(frame.Payload, &query); err != nil {
				daemonErrors <- err
				return
			}
			resource := protocol.ResourceKey{BackendIdentity: "http://localhost:18234", WorkspaceID: testWorkspaceID, RuntimeID: runtimeID, UID: 501, DisplayID: 1}
			source := protocol.MirrorSourceDescriptor{MirrorSourceBinding: protocol.MirrorSourceBinding{Resource: resource, Source: protocol.MirrorSource{Kind: protocol.MirrorSourcePhysical, SourceID: "display:primary"}, NativeEpoch: nativeEpoch, Generation: "display", Primary: true}, DisplayID: 1, Name: "Primary display", Width: 1920, Height: 1080, Scale: 1, GeometryRevision: 1}
			reply := protocol.MirrorSourcesResult{RuntimeEnvelope: query.RuntimeEnvelope, Sources: []protocol.MirrorSourceDescriptor{source}}
			select {
			case <-unavailableSourceQuery:
				reply.Reason, reply.Sources = protocol.MirrorSourceNativeUnavailable, nil
			default:
			}
			raw, err := json.Marshal(reply)
			if err != nil {
				daemonErrors <- err
				return
			}
			if err := conn.WriteJSON(protocol.Message{Type: protocol.EventMirrorSourcesResult, Payload: raw}); err != nil {
				daemonErrors <- err
				return
			}
		}
	}
	go serveCatalog(conn, "native")
	token, err := jwt.NewWithClaims(jwt.SigningMethodHS256, jwt.MapClaims{"sub": userID, "exp": time.Now().Add(time.Hour).Unix()}).SignedString(auth.JWTSecret())
	if err != nil {
		t.Fatal(err)
	}
	body := map[string]any{"viewer_id": "viewer", "offer": map[string]string{"type": "offer", "sdp": "offer-sdp"}, "protocol_version": 2, "transport": "video", "source": map[string]string{"kind": "physical", "source_id": "display:primary"}, "source_generation": "display"}
	if version == 1 {
		delete(body, "protocol_version")
		delete(body, "transport")
		delete(body, "source")
		delete(body, "source_generation")
	}
	req := withURLParam(newRequestAs(userID, http.MethodPost, "/mirror/sessions", body), "runtimeId", runtimeID)
	req.Header.Set("Authorization", "Bearer "+token)
	var created mirrorSessionResponse
	testutil.Call(t, middleware.Auth(h.Queries, nil, nil, nil)(http.HandlerFunc(h.CreateMirrorSession)).ServeHTTP, req).Want(http.StatusCreated).JSON(&created)
	readFrame := func(want string) protocol.Message {
		t.Helper()
		select {
		case frame := <-frames:
			if frame.Type != want {
				t.Fatalf("type=%s want %s", frame.Type, want)
			}
			t.Logf("wire %s: %s", frame.Type, frame.Payload)
			return frame
		case err := <-daemonErrors:
			t.Fatal(err)
		case <-time.After(time.Second):
			t.Fatal("missing daemon frame")
		}
		return protocol.Message{}
	}
	offerFrame := readFrame(protocol.EventMirrorOffer)
	var offer protocol.MirrorOfferPayload
	if err := json.Unmarshal(offerFrame.Payload, &offer); err != nil {
		t.Fatal(err)
	}
	if offer.ViewerGrant == nil || (version == 2 && (offer.Source == nil || offer.Source.Kind != protocol.MirrorSourcePhysical)) || (version == 1 && (offer.Source != nil || offer.ViewerGrant.Source.Kind != protocol.MirrorSourcePhysical)) {
		t.Fatalf("missing source grant: %+v", offer)
	}
	if err := h.HandleDaemonMirrorViewer(context.Background(), daemonws.ClientIdentity{DaemonID: daemonID, WorkspaceID: testWorkspaceID, RuntimeIDs: []string{runtimeID}}, protocol.MirrorViewerPayload{WorkspaceID: testWorkspaceID, RuntimeID: runtimeID, DaemonID: daemonID, ViewerID: "viewer", Active: true}); err != nil {
		t.Fatal(err)
	}
	if replacementEpoch == "overlap" {
		connectMirrorViewerDaemon(t, &h, identity)
		deadline := time.Now().Add(time.Second)
		for h.DaemonHub.RuntimeConnectionCount(runtimeID) != 2 {
			if time.Now().After(deadline) {
				t.Fatal("second daemon connection did not register")
			}
			time.Sleep(time.Millisecond)
		}
		replacementEpoch = ""
	}
	// When: a live viewer renews, then workspace membership is revoked.
	renew := withURLParams(newRequestAs(userID, http.MethodPost, "/renew", nil), "runtimeId", runtimeID, "sessionId", created.ID)
	renew.Header.Set("Authorization", "Bearer "+token)
	if version == 2 {
		renewHandler := middleware.Auth(h.Queries, nil, nil, nil)(http.HandlerFunc(h.RenewMirrorSession)).ServeHTTP
		dropSourceQuery <- struct{}{}
		ctx, cancel := context.WithTimeout(renew.Context(), time.Second)
		defer cancel()
		var failure struct{ Reason string }
		testutil.Call(t, renewHandler, renew.Clone(ctx)).Want(http.StatusGatewayTimeout).JSON(&failure)
		select {
		case <-droppedSourceQuery:
		default:
			t.Fatal("renewal did not reach the daemon before timing out")
		}
		if failure.Reason != "daemon_timeout" {
			t.Fatalf("renewal timeout reason = %q", failure.Reason)
		}
		pending, err := h.MirrorGrants.Lookup(created.ID, userID, runtimeID, time.Now())
		if err != nil || !pending.Grant.ExpiresAt.Equal(offer.ViewerGrant.ExpiresAt) {
			t.Fatalf("timed-out renewal must preserve the original grant deadline, lookup error: %v", err)
		}
		unavailableSourceQuery <- struct{}{}
		testutil.Call(t, renewHandler, renew).Want(http.StatusServiceUnavailable).JSON(&failure)
		if failure.Reason != "daemon_unavailable" {
			t.Fatalf("unavailable source reason = %q", failure.Reason)
		}
		pending, err = h.MirrorGrants.Lookup(created.ID, userID, runtimeID, time.Now())
		if err != nil || pending.Grant.GrantID != offer.ViewerGrant.GrantID || !pending.Grant.ExpiresAt.Equal(offer.ViewerGrant.ExpiresAt) {
			t.Fatalf("temporarily unavailable source must preserve the original grant, lookup error: %v", err)
		}
		testutil.Call(t, renewHandler, renew).Want(http.StatusOK)
	} else {
		h.sweepViewerGrants(context.Background())
	}
	readFrame(protocol.EventMirrorViewerRenew)
	if replacementEpoch != "" {
		if err := conn.Close(); err != nil {
			t.Fatal(err)
		}
		deadline := time.Now().Add(3 * time.Second)
		for h.DaemonHub.RuntimeConnectionCount(runtimeID) != 0 {
			if time.Now().After(deadline) {
				t.Fatal("original control connection did not disconnect")
			}
			time.Sleep(time.Millisecond)
		}
		replacement := connectMirrorViewerDaemon(t, &h, identity)
		go serveCatalog(replacement, replacementEpoch)
		var failure struct{ Reason string }
		renewHandler := middleware.Auth(h.Queries, nil, nil, nil)(http.HandlerFunc(h.RenewMirrorSession)).ServeHTTP
		testutil.Call(t, renewHandler, renew).Want(http.StatusConflict).JSON(&failure)
		if failure.Reason != "transport" {
			t.Fatalf("renewal on replaced control connection returned %q, want transport", failure.Reason)
		}
		if _, err := h.MirrorGrants.Lookup(created.ID, userID, runtimeID, time.Now()); err == nil {
			t.Fatal("grant from the retired control connection was retained")
		}
		return
	}
	member, err := h.Queries.GetMemberByUserAndWorkspace(context.Background(), db.GetMemberByUserAndWorkspaceParams{UserID: parseUUID(userID), WorkspaceID: parseUUID(testWorkspaceID)})
	if err != nil {
		t.Fatal(err)
	}
	if err := h.Queries.DeleteMember(context.Background(), member.ID); err != nil {
		t.Fatal(err)
	}
	h.sweepViewerGrants(context.Background())
	// Then: the exact existing grant receives targeted revocation and cannot renew again.
	revokeFrame := readFrame(protocol.EventMirrorViewerRevoke)
	var revoke protocol.MirrorViewerRevokePayload
	if err := json.Unmarshal(revokeFrame.Payload, &revoke); err != nil {
		t.Fatal(err)
	}
	if revoke.GrantID != offer.ViewerGrant.GrantID || revoke.SessionID != created.ID {
		t.Fatal("revoked wrong viewer")
	}
	if _, err := h.MirrorGrants.Lookup(created.ID, userID, runtimeID, time.Now()); err == nil {
		t.Fatal("revoked grant retained")
	}
}
