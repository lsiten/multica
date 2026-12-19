package handler

import (
	"net/http"
	"testing"
	"time"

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
