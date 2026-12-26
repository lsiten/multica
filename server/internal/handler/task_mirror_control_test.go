package handler

import (
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/multica-ai/multica/server/internal/auth"
	"github.com/multica-ai/multica/server/internal/middleware"
	"github.com/multica-ai/multica/server/internal/mirror"
	"github.com/multica-ai/multica/server/internal/testutil"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

func TestRuntimeViewerOrderedControlRequiresLiveBoundViewer(t *testing.T) {
	runtimeID := dbfx.Runtime(t, "Runtime viewer", testutil.Cols{
		"owner_id": testUserID, "workspace_id": testWorkspaceID, "daemon_id": "desktop-daemon", "status": "online",
	})
	h := *testHandler
	h.MirrorGrants = mirror.NewViewerGrantStore()
	h.mirrorControls = newMirrorControlBroker()
	user, err := h.Queries.GetUser(t.Context(), parseUUID(testUserID))
	if err != nil {
		t.Fatal(err)
	}
	token, err := h.issueJWT(user, auth.SessionClientLoginToken)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	record := mirror.ViewerGrantRecord{
		Grant: protocol.MirrorViewerGrant{SessionID: "viewer", UserID: testUserID, RuntimeID: runtimeID, WorkspaceID: testWorkspaceID,
			Source: protocol.MirrorSource{Kind: protocol.MirrorSourcePhysical, SourceID: "screen"}, ExpiresAt: now.Add(time.Minute)},
		CredentialHash: auth.HashToken(token), CredentialKind: "jwt", CredentialExpiry: now.Add(time.Minute),
		DaemonID: "desktop-daemon", Active: true,
	}
	if err := h.MirrorGrants.Add(record, now); err != nil {
		t.Fatal(err)
	}
	lease, ok := h.mirrorControls.activateDirect(testWorkspaceID, runtimeID, record.DaemonID, testUserID, "control", "viewer", now)
	if !ok {
		t.Fatal("could not start control")
	}
	path := "/api/runtimes/" + runtimeID + "/mirror/sessions/viewer/control"
	call := func(fn http.HandlerFunc, data any, id string) *testutil.Response {
		req := withURLParams(newRequest(http.MethodPost, path, data), "sessionId", "viewer", "runtimeId", runtimeID)
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("X-Mirror-Control-ID", id)
		return testutil.Call(t, middleware.Auth(h.Queries, nil, nil)(fn).ServeHTTP, req)
	}
	var status mirrorControlStatusResponse
	call(h.RequestAgentDesktopControl, nil, "").Want(http.StatusOK).JSON(&status)
	if !status.OrderedMoves || !status.OrderedScroll || status.ControlID != lease.ID {
		t.Fatalf("missing viewer input capability: %+v", status)
	}
	stream := uuid.New()
	lease.moves.record(stream, 3)
	order := map[string]any{"control_id": lease.ID, "stream": stream, "sequence": 2}
	data := map[string]any{"source": record.Grant.Source, "action": "move", "x": .25, "y": .5, "move_order": order}
	call(h.SendAgentDesktopControlInput, data, "").Want(http.StatusBadRequest)
	call(h.SendAgentDesktopControlInput, data, "other").Want(http.StatusBadRequest)
	call(h.SendAgentDesktopControlInput, data, lease.ID).Want(http.StatusOK)
	data["action"] = "scroll"
	call(h.SendAgentDesktopControlInput, data, lease.ID).Want(http.StatusBadRequest)
	order["scroll_batch"] = 1
	data["dy"] = -3
	call(h.SendAgentDesktopControlInput, data, lease.ID).Want(http.StatusOK)
	data["source"] = protocol.MirrorSource{Kind: protocol.MirrorSourcePhysical, SourceID: "different"}
	call(h.SendAgentDesktopControlInput, data, lease.ID).Want(http.StatusForbidden)
	data["source"] = record.Grant.Source
	// A zero cumulative position must never invoke the wheel on the daemon.
	order["sequence"], data["dy"] = 4, 0
	call(h.SendAgentDesktopControlInput, data, lease.ID).Want(http.StatusOK)
	h.MirrorGrants.RemoveIfCurrent(record)
	call(h.SendAgentDesktopControlInput, data, lease.ID).Want(http.StatusForbidden)
	legacy, inactive, missingTask, otherLogin := record, record, record, record
	legacy.Legacy = true
	inactive.Active = false
	missingTask.TaskID = uuid.NewString()
	otherLogin.CredentialHash = "replaced"
	for _, invalid := range []mirror.ViewerGrantRecord{legacy, inactive, missingTask, otherLogin} {
		if err := h.MirrorGrants.Add(invalid, now); err != nil {
			t.Fatal(err)
		}
		call(h.SendAgentDesktopControlInput, data, lease.ID).Want(http.StatusForbidden)
		h.MirrorGrants.RemoveIfCurrent(invalid)
	}
}

func TestTaskMirrorControlRejectsStaleViewer(t *testing.T) {
	runtimeID := dbfx.Runtime(t, "Task mirror controls", testutil.Cols{
		"owner_id": testUserID, "workspace_id": testWorkspaceID, "daemon_id": "desktop-daemon", "status": "online",
	})
	h := *testHandler
	h.MirrorGrants = mirror.NewViewerGrantStore()
	h.mirrorControls = newMirrorControlBroker()
	now := time.Now()
	if _, ok := h.mirrorControls.activateDirect(testWorkspaceID, runtimeID, "desktop-daemon", testUserID, "current", "active-session", now); !ok {
		t.Fatal("fixture could not start control")
	}
	req := func(method string, body any) *http.Request {
		return withURLParams(newRequest(method, "/api/runtimes/"+runtimeID+"/mirror/sessions/old-session/control", body), "sessionId", "old-session", "runtimeId", runtimeID)
	}
	testutil.Call(t, h.RequestAgentDesktopControl, req(http.MethodPost, nil)).Want(http.StatusForbidden)
	testutil.Call(t, h.SendAgentDesktopControlInput, req(http.MethodPost, map[string]any{
		"source": map[string]any{"kind": "physical", "source_id": "screen"}, "action": "press", "key": "return",
	})).Want(http.StatusForbidden)
	testutil.Call(t, h.StopAgentDesktopControl, req(http.MethodDelete, nil)).Want(http.StatusNoContent)
	if _, ok := h.mirrorControls.touch(runtimeID, testUserID, "active-session", "current", now); !ok {
		t.Fatal("old session interrupted the active controller")
	}
}

func TestMirrorControlSequencedMovesAreBoundToTheActiveLease(t *testing.T) {
	runtimeID := dbfx.Runtime(t, "Sequenced mirror input", testutil.Cols{
		"owner_id": testUserID, "workspace_id": testWorkspaceID, "daemon_id": "desktop-daemon", "status": "online",
	})
	h := *testHandler
	h.mirrorControls = newMirrorControlBroker()
	lease, ok := h.mirrorControls.activateDirect(testWorkspaceID, runtimeID, "desktop-daemon", testUserID, "current", "", time.Now())
	if !ok {
		t.Fatal("could not start control")
	}
	path := "/api/runtimes/" + runtimeID + "/agent-desktop/control"
	var status mirrorControlStatusResponse
	testutil.Call(t, h.GetAgentDesktopControl, withURLParams(newRequest(http.MethodGet, path, nil), "runtimeId", runtimeID)).Want(http.StatusOK).JSON(&status)
	if !status.OrderedMoves || status.ControlID != lease.ID {
		t.Fatal("missing ordering capability or lease ID")
	}
	stream := uuid.New()
	lease.moves.record(stream, 10)
	send := func(action, id string, seq int) *testutil.Response {
		req := withURLParams(newRequest(http.MethodPost, path+"/input", map[string]any{
			"source": map[string]any{"kind": "physical", "source_id": "screen"},
			"action": action, "x": 0.4, "y": 0.5,
			"move_order": map[string]any{"control_id": id, "stream": stream, "sequence": seq},
		}), "runtimeId", runtimeID)
		return testutil.Call(t, h.SendAgentDesktopControlInput, req)
	}
	send("move", "", 9).Want(http.StatusBadRequest)
	send("move", "previous", 9).Want(http.StatusConflict)
	send("move", "current", 0).Want(http.StatusBadRequest)
	send("click", "current", 9).Want(http.StatusBadRequest)
	// No daemon is attached. Stale and duplicate moves must be acknowledged locally.
	send("move", "current", 9).Want(http.StatusOK)
	send("move", "current", 10).Want(http.StatusOK)
}
