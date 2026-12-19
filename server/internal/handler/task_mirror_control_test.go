package handler

import (
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/multica-ai/multica/server/internal/mirror"
	"github.com/multica-ai/multica/server/internal/testutil"
)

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
