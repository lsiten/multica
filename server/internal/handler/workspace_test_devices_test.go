package handler

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"image"
	"image/png"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/gorilla/websocket"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/auth"
	"github.com/multica-ai/multica/server/internal/daemonws"
	"github.com/multica-ai/multica/server/internal/middleware"
	"github.com/multica-ai/multica/server/internal/sandboxtest/devicepolicy"
	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/stretchr/testify/require"
)

func TestWorkspaceTestDeviceKeepsIdentityAndLastOnlineTimeAcrossDisconnect(t *testing.T) {
	rt := testDeviceRuntime(t)
	base := time.Date(2026, 11, 29, 10, 0, 0, 0, time.UTC)
	device := protocol.TestDeviceObservation{
		Fingerprint: strings.Repeat("a", 64), Backend: protocol.TestDeviceAndroid,
		Platform: "android", Kind: "physical", Name: "QA phone", Presence: protocol.TestDeviceOnline, DriverReady: true,
	}
	connected := protocol.TestDeviceDiscovery{Backends: []protocol.TestDeviceBackend{device.Backend}, Devices: []protocol.TestDeviceObservation{device}}
	require.NoError(t, testHandler.recordTestDeviceDiscovery(t.Context(), rt, connected, base))
	initial := findTestDevice(t, rt)
	require.NoError(t, testHandler.recordTestDeviceDiscovery(t.Context(), rt, protocol.TestDeviceDiscovery{Backends: connected.Backends}, base.Add(time.Minute)))
	removed := findTestDevice(t, rt)
	require.Equal(t, initial.ID, removed.ID)
	require.Equal(t, "offline", removed.Presence)
	require.True(t, removed.LastOnlineAt.Time.Equal(base))

	require.NoError(t, testHandler.recordTestDeviceDiscovery(t.Context(), rt, connected, base.Add(2*time.Minute)))
	reconnected := findTestDevice(t, rt)
	require.Equal(t, initial.ID, reconnected.ID)
	require.Equal(t, "online", reconnected.Presence)
	require.True(t, reconnected.LastOnlineAt.Time.Equal(base.Add(2*time.Minute)))
}

func TestWorkspaceTestDeviceBridgeDispatchesToAnotherRuntimeOnlyOnce(t *testing.T) {
	const daemonID = "test-device-bridge-host"
	rt := testDeviceRuntime(t, testutil.Cols{"daemon_id": daemonID, "status": "online"})
	sandbox := testDeviceRuntime(t)
	ctx := t.Context()
	now := time.Now().UTC()
	observation := protocol.TestDeviceObservation{
		Fingerprint: strings.Repeat("b", 64), Backend: protocol.TestDeviceDesktop,
		Platform: "windows", Kind: "desktop", Name: "QA desktop", Presence: protocol.TestDeviceOnline, DriverReady: true,
	}
	require.NoError(t, testHandler.recordTestDeviceDiscovery(ctx, rt, protocol.TestDeviceDiscovery{
		Backends: []protocol.TestDeviceBackend{observation.Backend}, Devices: []protocol.TestDeviceObservation{observation},
	}, now))
	device := findTestDevice(t, rt)
	registered, err := testHandler.Queries.SetWorkspaceTestDevicePolicy(ctx, db.SetWorkspaceTestDevicePolicyParams{
		WorkspaceID: rt.WorkspaceID, ID: device.ID, Registered: true, ExpectedRevision: device.PolicyRevision, Policy: json.RawMessage(`{}`),
	})
	require.NoError(t, err)
	agent := dbfx.Agent(t, "Device test agent", uuidToString(sandbox.ID))
	task := dbfx.Task(t, agent, testutil.Cols{"runtime_id": uuidToString(sandbox.ID), "status": "running"})
	token := strings.Repeat("a", 64)
	digest := sha256.Sum256([]byte(token))
	action := protocol.TestDeviceAction{Fingerprint: observation.Fingerprint, Backend: observation.Backend, Platform: "windows", Application: "qa.exe", ExpectedText: "Ready"}
	encodedAction, err := json.Marshal(action)
	require.NoError(t, err)
	lease, err := testHandler.Queries.AcquireWorkspaceTestDeviceLease(ctx, db.AcquireWorkspaceTestDeviceLeaseParams{
		WorkspaceID: rt.WorkspaceID, DeviceID: device.ID, TaskID: parseUUID(task), AgentID: parseUUID(agent), MemberUserID: rt.OwnerID,
		LeaseID: pgtype.UUID{Bytes: uuid.New(), Valid: true}, PolicyRevision: registered.PolicyRevision, Application: "qa.exe",
		Operations: []string{"launch", "read_ui"}, BridgeDigest: hex.EncodeToString(digest[:]), BridgeAction: encodedAction,
		ExpiresAt: pgtype.Timestamptz{Time: now.Add(time.Minute), Valid: true}, FreshAfter: pgtype.Timestamptz{Time: now.Add(-time.Minute), Valid: true},
	})
	require.NoError(t, err)
	hub := daemonws.NewHub()
	h := &Handler{Queries: testHandler.Queries, DaemonHub: hub}
	ws := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hub.HandleWebSocket(w, r, daemonws.ClientIdentity{DaemonID: daemonID, WorkspaceID: uuidToString(rt.WorkspaceID), RuntimeIDs: []string{uuidToString(rt.ID)}})
	}))
	defer ws.Close()
	conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(ws.URL, "http"), nil)
	require.NoError(t, err)
	defer conn.Close()
	require.Eventually(t, func() bool { return hub.RuntimeConnectionCount(uuidToString(rt.ID)) == 1 }, time.Second, 5*time.Millisecond)
	request := func(token string) *http.Request {
		r := squadScopeReq("", http.MethodPost, "/api/e2e/device-bridge", nil, map[string]string{
			"workspaceId": uuidToString(rt.WorkspaceID), "deviceId": uuidToString(device.ID), "leaseId": uuidToString(lease.LeaseID),
		})
		r.Header.Set("Authorization", "Bearer "+token)
		return r
	}
	testutil.Call(t, h.BridgeTestDeviceAction, request(strings.Repeat("b", 64))).Want(http.StatusForbidden)
	result := httptest.NewRecorder()
	done := make(chan struct{})
	go func() { defer close(done); h.BridgeTestDeviceAction(result, request(token)) }()
	require.NoError(t, conn.SetReadDeadline(time.Now().Add(2*time.Second)))
	var frame protocol.Message
	require.NoError(t, conn.ReadJSON(&frame))
	require.Equal(t, protocol.EventTestDeviceActionQuery, frame.Type)
	var query protocol.TestDeviceActionQuery
	require.NoError(t, json.Unmarshal(frame.Payload, &query))
	require.Equal(t, uuidToString(rt.ID), query.RuntimeID)
	require.Equal(t, action, query.Action)
	payload, err := json.Marshal(protocol.TestDeviceActionResult{RuntimeEnvelope: query.RuntimeEnvelope, Found: true})
	require.NoError(t, err)
	require.NoError(t, conn.WriteJSON(protocol.Message{Type: protocol.EventTestDeviceActionResult, Payload: payload}))
	select {
	case <-done:
		require.Equal(t, http.StatusOK, result.Code, result.Body.String())
		require.JSONEq(t, `{"found":true}`, result.Body.String())
	case <-time.After(2 * time.Second):
		t.Fatal("no bridge response")
	}
	testutil.Call(t, h.BridgeTestDeviceAction, request(token)).Want(http.StatusForbidden)
}

func testDeviceRuntime(t *testing.T, columns ...testutil.Cols) db.AgentRuntime {
	t.Helper()
	id := dbfx.Runtime(t, "Workspace test device runtime", columns...)
	t.Cleanup(func() {
		dbfx.Exec(t, `DELETE FROM workspace_test_device_lease l USING workspace_test_device d WHERE l.device_id = d.id AND d.runtime_id = $1`, id)
		dbfx.Exec(t, `DELETE FROM workspace_test_device WHERE runtime_id = $1`, id)
	})
	rt, err := testHandler.Queries.GetAgentRuntime(t.Context(), parseUUID(id))
	require.NoError(t, err)
	return rt
}

func findTestDevice(t *testing.T, runtime db.AgentRuntime) db.ListWorkspaceTestDevicesRow {
	t.Helper()
	devices, err := testHandler.Queries.ListWorkspaceTestDevices(t.Context(), runtime.WorkspaceID)
	require.NoError(t, err)
	for _, device := range devices {
		if device.RuntimeID == runtime.ID {
			return device
		}
	}
	t.Fatal("test device not found")
	return db.ListWorkspaceTestDevicesRow{}
}

func TestWorkspaceMobileToolRequiresTapGrantAndReleasesDevice(t *testing.T) {
	const host = "test-mobile-device-host"
	const app = "com.example.mobile"
	target := testDeviceRuntime(t, testutil.Cols{"daemon_id": host, "status": "online"})
	taskRuntime := testDeviceRuntime(t)
	ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
	defer cancel()
	issued := time.Now().UTC().Truncate(time.Microsecond)
	workspace := uuidToString(target.WorkspaceID)
	runtimeID := uuidToString(taskRuntime.ID)
	agent := dbfx.Agent(t, "Mobile operator", runtimeID)
	task := dbfx.Task(t, agent, testutil.Cols{"runtime_id": runtimeID, "status": "running", "dispatched_at": issued})
	observation := protocol.TestDeviceObservation{
		Fingerprint: strings.Repeat("7", 64), Backend: protocol.TestDeviceSimulator,
		Platform: "ios", Kind: "simulator", Name: "QA simulator", Presence: protocol.TestDeviceOnline,
	}
	require.NoError(t, testHandler.recordTestDeviceDiscovery(ctx, target, protocol.TestDeviceDiscovery{
		Backends: []protocol.TestDeviceBackend{observation.Backend}, Devices: []protocol.TestDeviceObservation{observation},
	}, issued))
	device := findTestDevice(t, target)
	member, err := testHandler.Queries.GetMemberByUserAndWorkspace(ctx, db.GetMemberByUserAndWorkspaceParams{
		WorkspaceID: target.WorkspaceID, UserID: target.OwnerID,
	})
	require.NoError(t, err)
	setGrant := func(revision int64, operations ...devicepolicy.Operation) int64 {
		t.Helper()
		policy, err := json.Marshal(devicepolicy.Policy{Grants: []devicepolicy.Grant{{
			Principal: devicepolicy.Principal{Kind: "agent", ID: uuid.MustParse(agent)}, Applications: []string{app}, Operations: operations,
		}}})
		require.NoError(t, err)
		result, err := testHandler.Queries.SetWorkspaceTestDevicePolicy(ctx, db.SetWorkspaceTestDevicePolicyParams{
			WorkspaceID: target.WorkspaceID, ID: device.ID, Registered: true, ExpectedRevision: revision, Policy: policy,
		})
		require.NoError(t, err)
		return result.PolicyRevision
	}
	revision := setGrant(device.PolicyRevision, devicepolicy.Launch, devicepolicy.ReadUI)
	hub := daemonws.NewHub()
	h := &Handler{Queries: testHandler.Queries, TxStarter: testHandler.TxStarter, DaemonHub: hub, localReviewRelay: testHandler.localReviewRelay}
	ctx = middleware.SetMemberContext(ctx, workspace, member)
	ctx = auth.WithTaskActor(ctx, auth.TaskActor{
		TaskID: task, RuntimeID: runtimeID, AgentID: agent, WorkspaceID: workspace, UserID: uuidToString(member.UserID),
		Bound: true, DispatchedAt: issued,
	})
	request := func() *http.Request {
		body, err := json.Marshal(deviceLeaseRequest{DeviceID: uuidToString(device.ID), Platform: "ios", Application: app, TapText: "Save", Capture: true})
		require.NoError(t, err)
		r := httptest.NewRequestWithContext(ctx, http.MethodPost, "/api/e2e/device/mobile", strings.NewReader(string(body)))
		r.Header.Set("X-User-ID", uuidToString(member.UserID))
		return r
	}
	testutil.Call(t, h.OperateTestDevice, request()).Want(http.StatusConflict)
	setGrant(revision, devicepolicy.Launch, devicepolicy.ReadUI, devicepolicy.Interact, devicepolicy.Screenshot)
	ws := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hub.HandleWebSocket(w, r, daemonws.ClientIdentity{DaemonID: host, WorkspaceID: workspace, RuntimeIDs: []string{uuidToString(target.ID)}})
	}))
	defer ws.Close()
	conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(ws.URL, "http"), nil)
	require.NoError(t, err)
	defer conn.Close()
	require.Eventually(t, func() bool { return hub.RuntimeConnectionCount(uuidToString(target.ID)) == 1 }, time.Second, 5*time.Millisecond)
	response := httptest.NewRecorder()
	done := make(chan struct{})
	req := request()
	go func() { defer close(done); h.OperateTestDevice(response, req) }()
	defer func() { cancel(); <-done }()
	require.NoError(t, conn.SetReadDeadline(time.Now().Add(2*time.Second)))
	var frame protocol.Message
	require.NoError(t, conn.ReadJSON(&frame))
	require.Equal(t, protocol.EventTestDeviceActionQuery, frame.Type)
	var query protocol.TestDeviceActionQuery
	require.NoError(t, json.Unmarshal(frame.Payload, &query))
	require.Equal(t, uuidToString(target.ID), query.RuntimeID)
	require.True(t, query.Action.Mobile)
	require.Equal(t, "Save", query.Action.TapText)
	require.True(t, query.Action.Capture)
	var screenshot bytes.Buffer
	require.NoError(t, png.Encode(&screenshot, image.NewRGBA(image.Rect(0, 0, 10, 10))))
	progress := protocol.TestDeviceActionProgress{
		RuntimeEnvelope: query.RuntimeEnvelope,
		Step:            protocol.E2EActiveStep{Index: 2, Total: 3, Kind: "inspect"},
		Screenshot:      screenshot.Bytes(),
	}
	progressPayload, err := json.Marshal(progress)
	require.NoError(t, err)
	require.NoError(t, conn.WriteJSON(protocol.Message{Type: protocol.EventTestDeviceActionProgress, Payload: progressPayload}))
	require.Eventually(t, func() bool {
		preview := h.localReviewRelay.sandboxPreview(target.WorkspaceID, taskRuntime.ID, parseUUID(task), true)
		return preview != nil && preview.Frame != nil && bytes.Equal(preview.Frame.PNG, screenshot.Bytes())
	}, time.Second, 10*time.Millisecond)
	require.Nil(t, h.localReviewRelay.sandboxPreview(target.WorkspaceID, target.ID, parseUUID(task), true))
	lightPreview := h.localReviewRelay.sandboxPreview(target.WorkspaceID, taskRuntime.ID, parseUUID(task), false)
	require.NotNil(t, lightPreview)
	require.Nil(t, lightPreview.Frame)
	payload, err := json.Marshal(protocol.TestDeviceActionResult{RuntimeEnvelope: query.RuntimeEnvelope, Controls: []protocol.TestDeviceControl{
		{Kind: "text", Label: "Saved"},
	}})
	require.NoError(t, err)
	require.NoError(t, conn.WriteJSON(protocol.Message{Type: protocol.EventTestDeviceActionResult, Payload: payload}))
	select {
	case <-done:
		require.Equal(t, http.StatusOK, response.Code, response.Body.String())
		require.JSONEq(t, `{"status":"completed","device_id":"`+uuidToString(device.ID)+`","controls":[{"kind":"text","label":"Saved"}]}`, response.Body.String())
	case <-ctx.Done():
		t.Fatal("mobile operation did not finish")
	}
	require.False(t, findTestDevice(t, target).LeasedTaskID.Valid)
}
