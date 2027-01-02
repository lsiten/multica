package handler

import (
	"encoding/json"
	"net/http"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/gorilla/websocket"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/auth"
	"github.com/multica-ai/multica/server/internal/daemonws"
	"github.com/multica-ai/multica/server/internal/middleware"
	"github.com/multica-ai/multica/server/internal/mirror"
	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

type windowCatalogDaemon struct {
	mu                sync.Mutex
	queries           []bool
	omitWindow        bool
	unavailableWindow bool
	windowGeneration  string
	offers            chan protocol.MirrorOfferPayload
}

func (d *windowCatalogDaemon) includeFlags() []bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	return append([]bool(nil), d.queries...)
}

func (d *windowCatalogDaemon) setWindow(generation string, omit, unavailable bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.windowGeneration = generation
	d.omitWindow = omit
	d.unavailableWindow = unavailable
}

func (d *windowCatalogDaemon) serve(t *testing.T, conn *websocket.Conn, runtimeID string) {
	t.Helper()
	for {
		var frame protocol.Message
		if err := conn.ReadJSON(&frame); err != nil {
			return
		}
		switch frame.Type {
		case protocol.EventMirrorSourcesQuery:
			var query protocol.MirrorSourcesQuery
			if err := json.Unmarshal(frame.Payload, &query); err != nil {
				t.Errorf("decode sources query: %v", err)
				return
			}
			d.mu.Lock()
			d.queries = append(d.queries, query.IncludeWindows)
			omitWindow, unavailableWindow, generation := d.omitWindow, d.unavailableWindow, d.windowGeneration
			d.mu.Unlock()

			resource := func(displayID uint32) protocol.ResourceKey {
				return protocol.ResourceKey{BackendIdentity: "http://localhost:18234", WorkspaceID: testWorkspaceID, RuntimeID: runtimeID, UID: 501, DisplayID: displayID}
			}
			sources := []protocol.MirrorSourceDescriptor{{
				MirrorSourceBinding: protocol.MirrorSourceBinding{Resource: resource(1), Source: protocol.MirrorSource{Kind: protocol.MirrorSourcePhysical, SourceID: "display:primary"}, NativeEpoch: "native-1", Generation: "display-gen-1", Primary: true},
				DisplayID:           1, Name: "Primary display", Width: 1920, Height: 1080, LogicalWidth: 1920, LogicalHeight: 1080, Scale: 1, GeometryRevision: 1,
			}}
			reply := protocol.MirrorSourcesResult{RuntimeEnvelope: query.RuntimeEnvelope}
			if query.IncludeWindows {
				if unavailableWindow {
					reply.Reason = protocol.MirrorSourceNativeUnavailable
				} else {
					if !omitWindow {
						sources = append(sources, protocol.MirrorSourceDescriptor{
							MirrorSourceBinding: protocol.MirrorSourceBinding{Resource: resource(1), Source: protocol.MirrorSource{Kind: protocol.MirrorSourceWindow, SourceID: "window:opaque-7"}, NativeEpoch: "native-1", Generation: generation, Primary: false},
							DisplayID:           1, Name: "Owner window", Width: 1280, Height: 720, LogicalWidth: 1280, LogicalHeight: 720, Scale: 1, GeometryRevision: 1,
						})
					}
					reply.Sources = sources
				}
			} else {
				reply.Sources = sources
			}
			raw, err := json.Marshal(reply)
			if err != nil {
				t.Errorf("marshal sources reply: %v", err)
				return
			}
			if err := conn.WriteJSON(protocol.Message{Type: protocol.EventMirrorSourcesResult, Payload: raw}); err != nil {
				return
			}
		case protocol.EventMirrorOffer:
			var offer protocol.MirrorOfferPayload
			if err := json.Unmarshal(frame.Payload, &offer); err == nil {
				d.offers <- offer
			}
		}
	}
}

func windowMirrorHandler(t *testing.T, daemonID string) (h *Handler, runtimeID string, state *windowCatalogDaemon, ownerToken, memberToken, memberID string) {
	t.Helper()
	runtimeID = dbfx.Runtime(t, "Window mirror", testutil.Cols{
		"workspace_id": testWorkspaceID, "owner_id": testUserID, "daemon_id": daemonID,
		"provider": "window-mirror-test", "device_info": "test", "visibility": "public", "status": "online",
		"metadata": testutil.Raw(`'{"capabilities":["mirror-viewer-grant-v1","screen-mirror-video-v2","agent-desktop-v1"]}'::jsonb`),
	})
	hCopy := *testHandler
	h = &hCopy
	h.DaemonHub = daemonws.NewHub()
	h.MirrorGrants = mirror.NewViewerGrantStore()
	h.MirrorSessions = mirror.NewSessionStore(mirror.SessionStoreOptions{})
	h.mirrorControls = newMirrorControlBroker()

	conn := connectMirrorViewerDaemon(t, h, daemonws.ClientIdentity{DaemonID: daemonID, UserID: testUserID, WorkspaceID: testWorkspaceID, RuntimeIDs: []string{runtimeID}})
	state = &windowCatalogDaemon{windowGeneration: "win-gen-1", offers: make(chan protocol.MirrorOfferPayload, 8)}
	go state.serve(t, conn, runtimeID)

	tokenFor := func(userID string) string {
		user, err := h.Queries.GetUser(t.Context(), parseUUID(userID))
		if err != nil {
			t.Fatal(err)
		}
		token, err := h.issueJWT(user, auth.SessionClientLoginToken)
		if err != nil {
			t.Fatal(err)
		}
		return token
	}
	memberID = createSecondWorkspaceMember(t)
	return h, runtimeID, state, tokenFor(testUserID), tokenFor(memberID), memberID
}

func windowMirrorRequest(userID, token, method, runtimeID, sessionID string, body any) *http.Request {
	path := "/api/runtimes/" + runtimeID + "/mirror/sessions"
	params := []string{"runtimeId", runtimeID}
	if sessionID != "" {
		path += "/" + sessionID
		params = append(params, "sessionId", sessionID)
	}
	req := withURLParams(newRequestAs(userID, method, path, body), params...)
	req.Header.Set("Authorization", "Bearer "+token)
	return req
}

func TestMirrorWindowSourcesOwnerExplicitGate(t *testing.T) {
	const daemonID = "window-sources-daemon"
	h, runtimeID, state, ownerToken, memberToken, memberID := windowMirrorHandler(t, daemonID)
	authHandler := middleware.Auth(h.Queries, nil, nil)(http.HandlerFunc(h.GetMirrorSources)).ServeHTTP

	getSources := func(query string, userID, token string) protocol.MirrorSourcesResult {
		t.Helper()
		req := withURLParam(newRequestAs(userID, http.MethodGet, "/api/runtimes/"+runtimeID+"/mirror/sources"+query, nil), "runtimeId", runtimeID)
		req.Header.Set("Authorization", "Bearer "+token)
		var catalog protocol.MirrorSourcesResult
		testutil.Call(t, authHandler, req).Want(http.StatusOK).JSON(&catalog)
		return catalog
	}

	if catalog := getSources("", testUserID, ownerToken); len(catalog.Sources) != 1 {
		t.Fatalf("default catalog=%+v", catalog.Sources)
	}
	if catalog := getSources("?include_windows=1", memberID, memberToken); len(catalog.Sources) != 1 {
		t.Fatalf("non-owner catalog leaked windows: %+v", catalog.Sources)
	}
	ownerCatalog := getSources("?include_windows=1", testUserID, ownerToken)
	if len(ownerCatalog.Sources) != 2 || ownerCatalog.Sources[1].Source.Kind != protocol.MirrorSourceWindow {
		t.Fatalf("owner include_windows=1 catalog=%+v", ownerCatalog.Sources)
	}
	if catalog := getSources("?include_windows=true", testUserID, ownerToken); len(catalog.Sources) != 1 {
		t.Fatalf("include_windows=true must not be treated as explicit 1: %+v", catalog.Sources)
	}
	got := state.includeFlags()
	want := []bool{false, false, true, false}
	if len(got) != len(want) {
		t.Fatalf("daemon include_windows queries=%v want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("daemon include_windows queries=%v want %v", got, want)
		}
	}

	taskReq := newRequestAs(testUserID, http.MethodGet, "/mirror/sources?include_windows=1", nil)
	taskReq.Header.Set("X-Actor-Source", "task_token")
	rt := db.AgentRuntime{OwnerID: parseUUID(testUserID)}
	if isWindowMirrorOwnerRequest(taskReq, rt) {
		t.Fatal("task token treated as runtime owner human request")
	}
}

func TestMirrorWindowSessionV2OwnerExactRenewAndNoFallback(t *testing.T) {
	const daemonID = "window-session-daemon"
	h, runtimeID, state, ownerToken, memberToken, memberID := windowMirrorHandler(t, daemonID)
	createHandler := middleware.Auth(h.Queries, nil, nil)(http.HandlerFunc(h.CreateMirrorSession)).ServeHTTP
	renewHandler := middleware.Auth(h.Queries, nil, nil)(http.HandlerFunc(h.RenewMirrorSession)).ServeHTTP

	createSession := func(userID, token string, extra map[string]any) (*testutil.Response, mirrorSessionResponse) {
		t.Helper()
		body := map[string]any{
			"viewer_id": "window-viewer-" + uuid.NewString()[:8], "offer": map[string]string{"type": "offer", "sdp": "window-offer-sdp"},
			"protocol_version": 2, "transport": "video",
			"source": map[string]string{"kind": "window", "source_id": "window:opaque-7"}, "source_generation": "win-gen-1",
		}
		for key, value := range extra {
			if value == nil {
				delete(body, key)
			} else {
				body[key] = value
			}
		}
		req := windowMirrorRequest(userID, token, http.MethodPost, runtimeID, "", body)
		var created mirrorSessionResponse
		resp := testutil.Call(t, createHandler, req)
		if resp.Code == http.StatusCreated {
			resp.JSON(&created)
		}
		return resp, created
	}

	if resp, _ := createSession(memberID, memberToken, nil); resp.Code != http.StatusForbidden {
		t.Fatalf("non-owner window session status=%d body=%s", resp.Code, resp.Text())
	}
	if resp, _ := createSession(testUserID, ownerToken, map[string]any{"video_profile": "smooth", "prefer_text": true}); resp.Code != http.StatusBadRequest {
		t.Fatalf("incompatible text preference status=%d", resp.Code)
	}
	if resp, _ := createSession(testUserID, ownerToken, map[string]any{"task_id": uuid.NewString()}); resp.Code != http.StatusForbidden {
		t.Fatalf("task-bound window session status=%d body=%s", resp.Code, resp.Text())
	}
	if resp, _ := createSession(testUserID, ownerToken, map[string]any{"protocol_version": 1}); resp.Code != http.StatusBadRequest {
		t.Fatalf("v1 window session status=%d body=%s", resp.Code, resp.Text())
	}
	if len(h.MirrorGrants.Records()) != 0 {
		t.Fatal("rejected window session retained a grant")
	}
	if flags := state.includeFlags(); len(flags) != 0 {
		t.Fatalf("rejected non-owner/task/v1 window attempts queried windows: %v", flags)
	}

	resp, created := createSession(testUserID, ownerToken, map[string]any{"video_profile": protocol.MirrorVideoProfileClear, "prefer_text": true})
	resp.Want(http.StatusCreated)
	if created.ViewerGrant == nil || created.ViewerGrant.Source.Kind != protocol.MirrorSourceWindow || created.ViewerGrant.SourceGeneration != "win-gen-1" {
		t.Fatalf("created window grant=%+v", created.ViewerGrant)
	}
	select {
	case offer := <-state.offers:
		if offer.ProtocolVersion != 2 || offer.Source == nil || offer.Source.Kind != protocol.MirrorSourceWindow || !offer.PreferText || offer.VideoProfile != protocol.MirrorVideoProfileClear {
			t.Fatalf("daemon offer did not preserve exact window or PreferText: %+v", offer)
		}
	case <-t.Context().Done():
		t.Fatal("daemon did not receive managed window offer")
	}

	activate := func(viewerID string) {
		t.Helper()
		if err := h.HandleDaemonMirrorViewer(t.Context(), daemonws.ClientIdentity{DaemonID: daemonID, WorkspaceID: testWorkspaceID, RuntimeIDs: []string{runtimeID}}, protocol.MirrorViewerPayload{WorkspaceID: testWorkspaceID, RuntimeID: runtimeID, DaemonID: daemonID, ViewerID: viewerID, Active: true}); err != nil {
			t.Fatal(err)
		}
	}
	activate(created.ViewerGrant.ViewerID)
	renew := func(sessionID string) *testutil.Response {
		return testutil.Call(t, renewHandler, windowMirrorRequest(testUserID, ownerToken, http.MethodPost, runtimeID, sessionID, nil))
	}
	renew(created.ID).Want(http.StatusOK)

	// Exact generation binding: a rebound window generation cannot renew the old grant.
	state.setWindow("win-gen-2", false, false)
	renew(created.ID).Want(http.StatusForbidden)
	if _, err := h.MirrorGrants.Lookup(created.ID, testUserID, runtimeID, time.Now()); err == nil {
		t.Fatal("stale window grant survived failed renewal")
	}

	// Ownership is rechecked on renewal; transferring the runtime revokes the window grant.
	_, owned := createSession(testUserID, ownerToken, map[string]any{"source_generation": "win-gen-2"})
	if owned.ID == "" || owned.ViewerGrant == nil {
		t.Fatal("expected fresh owner window session")
	}
	activate(owned.ViewerGrant.ViewerID)
	if _, err := testPool.Exec(t.Context(), "UPDATE agent_runtime SET owner_id = $1 WHERE id = $2", memberID, runtimeID); err != nil {
		t.Fatal(err)
	}
	renew(owned.ID).Want(http.StatusForbidden)
	if _, err := h.MirrorGrants.Lookup(owned.ID, testUserID, runtimeID, time.Now()); err == nil {
		t.Fatal("window grant survived runtime ownership transfer")
	}
}

func TestMirrorWindowCreateErrorNeverFallsBackAndGrantNeverControls(t *testing.T) {
	const daemonID = "window-nofallback-daemon"
	h, runtimeID, state, ownerToken, _, _ := windowMirrorHandler(t, daemonID)
	createHandler := middleware.Auth(h.Queries, nil, nil)(http.HandlerFunc(h.CreateMirrorSession)).ServeHTTP
	authMw := middleware.Auth(h.Queries, nil, nil)

	createWindow := func() (*testutil.Response, mirrorSessionResponse) {
		req := windowMirrorRequest(testUserID, ownerToken, http.MethodPost, runtimeID, "", map[string]any{
			"viewer_id": "window-nofallback-viewer-" + uuid.NewString()[:8], "offer": map[string]string{"type": "offer", "sdp": "window-offer-sdp"},
			"protocol_version": 2, "transport": "video",
			"source": map[string]string{"kind": "window", "source_id": "window:opaque-7"}, "source_generation": "win-gen-1",
		})
		var created mirrorSessionResponse
		resp := testutil.Call(t, createHandler, req)
		if resp.Code == http.StatusCreated {
			resp.JSON(&created)
		}
		return resp, created
	}

	// Window absent from an include_windows=true catalog: conflict, never physical primary fallback.
	state.setWindow("win-gen-1", true, false)
	if resp, _ := createWindow(); resp.Code != http.StatusConflict {
		t.Fatalf("missing window session status=%d body=%s", resp.Code, resp.Text())
	}
	// Native window enumeration failure: propagate failure, never physical primary fallback.
	state.setWindow("win-gen-1", false, true)
	if resp, _ := createWindow(); resp.Code != http.StatusConflict {
		t.Fatalf("unavailable window session status=%d body=%s", resp.Code, resp.Text())
	}
	if len(state.offers) != 0 || len(h.MirrorGrants.Records()) != 0 {
		t.Fatalf("fallback offer or grant produced: offers=%d grants=%d", len(state.offers), len(h.MirrorGrants.Records()))
	}

	// Create a live window grant and prove it cannot acquire or exercise display control.
	state.setWindow("win-gen-1", false, false)
	resp, created := createWindow()
	resp.Want(http.StatusCreated)
	if err := h.HandleDaemonMirrorViewer(t.Context(), daemonws.ClientIdentity{DaemonID: daemonID, WorkspaceID: testWorkspaceID, RuntimeIDs: []string{runtimeID}}, protocol.MirrorViewerPayload{WorkspaceID: testWorkspaceID, RuntimeID: runtimeID, DaemonID: daemonID, ViewerID: created.ViewerGrant.ViewerID, Active: true}); err != nil {
		t.Fatal(err)
	}
	record, err := h.MirrorGrants.Lookup(created.ID, testUserID, runtimeID, time.Now())
	if err != nil {
		t.Fatal(err)
	}

	callControl := func(fn http.HandlerFunc, body any) *testutil.Response {
		return testutil.Call(t, func(w http.ResponseWriter, r *http.Request) { authMw(http.HandlerFunc(fn)).ServeHTTP(w, r) }, windowMirrorRequest(testUserID, ownerToken, http.MethodPost, runtimeID, created.ID, body))
	}
	callControl(h.RequestAgentDesktopControl, nil).Want(http.StatusForbidden)
	windowSource := protocol.MirrorSource{Kind: protocol.MirrorSourceWindow, SourceID: "window:opaque-7"}
	callControl(h.SendAgentDesktopControlInput, map[string]any{"source": windowSource, "action": "click", "x": 0.5, "y": 0.5}).Want(http.StatusBadRequest)
	// Physical source with a window viewer session must also be refused.
	callControl(h.SendAgentDesktopControlInput, map[string]any{
		"source": protocol.MirrorSource{Kind: protocol.MirrorSourcePhysical, SourceID: "display:primary"}, "action": "press", "key": "return",
	}).Want(http.StatusForbidden)

	// Pending control approval is also blocked for a window grant.
	pending := h.mirrorControls.request(runtimeID, testWorkspaceID, testUserID, created.ID, time.Now())
	if pending.Request != nil {
		approveReq := withURLParams(windowMirrorRequest(testUserID, ownerToken, http.MethodPost, runtimeID, "", nil), "requestId", pending.Request.ID)
		testutil.Call(t, func(w http.ResponseWriter, r *http.Request) {
			authMw(http.HandlerFunc(h.ApproveAgentDesktopControl)).ServeHTTP(w, r)
		}, approveReq).Want(http.StatusConflict)
	}

	rtRow := db.AgentRuntime{ID: parseUUID(runtimeID), WorkspaceID: parseUUID(testWorkspaceID), DaemonID: pgtype.Text{String: daemonID, Valid: true}}
	if h.viewerControlAllowed(windowMirrorRequest(testUserID, ownerToken, http.MethodPost, runtimeID, created.ID, nil), rtRow, db.Member{}, nil) {
		t.Fatal("viewerControlAllowed accepted window grant")
	}
	if err := h.validateTaskMirrorAccess(t.Context(), db.Member{}, rtRow, record); err == nil {
		t.Fatal("window record passed task mirror access check")
	}
	if err := h.validateViewerCredential(t.Context(), record); err != nil {
		t.Fatalf("valid owner window credential rejected: %v", err)
	}
	legacy := record
	legacy.Legacy = true
	if err := h.validateViewerCredential(t.Context(), legacy); err == nil {
		t.Fatal("legacy window credential accepted")
	}
	withTask := record
	withTask.TaskID = uuid.NewString()
	if err := h.validateViewerCredential(t.Context(), withTask); err == nil {
		t.Fatal("task-bound window credential accepted")
	}

	resolveReq := windowMirrorRequest(testUserID, ownerToken, http.MethodGet, runtimeID, "", nil)
	resolveResp := testutil.Call(t, func(w http.ResponseWriter, r *http.Request) {
		if _, _, ok := h.resolveMirrorSource(w, r, rtRow, windowSource, ""); ok {
			t.Error("resolveMirrorSource resolved window for chat/task binding")
		}
	}, resolveReq)
	if resolveResp.Code != http.StatusForbidden {
		t.Fatalf("resolveMirrorSource window status=%d", resolveResp.Code)
	}
}
