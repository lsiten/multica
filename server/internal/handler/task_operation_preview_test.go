package handler

import (
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/middleware"
	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/stretchr/testify/require"
)

func TestNativePreviewShowsExistingCaptureToLateViewer(t *testing.T) {
	workspace := parseUUID("10000000-0000-0000-0000-000000000001")
	runtime := parseUUID("10000000-0000-0000-0000-000000000002")
	task := parseUUID("10000000-0000-0000-0000-000000000003")
	lease := db.WorkspaceTestDeviceLease{
		WorkspaceID: workspace, TaskID: task, LeaseID: parseUUID("10000000-0000-0000-0000-000000000004"),
		ExpiresAt: pgtype.Timestamptz{Time: time.Now().Add(time.Minute), Valid: true},
	}
	relay := &localReviewRelay{}
	exchange, err := relay.enqueue(protocol.LocalReviewCommand{
		WorkspaceID: uuidToString(workspace), RuntimeID: uuidToString(runtime), PreviewTaskID: uuidToString(task),
		Action: "environment", Environment: &protocol.EnvironmentCommand{Action: "sandbox_device_test",
			DeviceTest: &protocol.SandboxDeviceTestRequest{LeaseID: uuidToString(lease.LeaseID), Capture: true}},
	})
	require.NoError(t, err)
	require.NotNil(t, relay.claim(uuidToString(workspace), uuidToString(runtime)).Command)

	screenshot := []byte("captured control")
	relay.recordNativePreview(lease, screenshot)
	require.Nil(t, relay.sandboxPreview(workspace, runtime, task, false).Frame)
	preview := relay.sandboxPreview(workspace, runtime, task, true)
	require.NotNil(t, preview.Frame)
	require.Equal(t, screenshot, preview.Frame.PNG)
	require.True(t, relay.complete(uuidToString(workspace), uuidToString(runtime), exchange.command.ID,
		protocol.LocalReviewResult{ClaimToken: exchange.command.ClaimToken}))
	require.Nil(t, relay.sandboxPreview(workspace, runtime, task, true))
}

func TestTaskOperationPreviewIsVisibleOnlyForTheActiveRun(t *testing.T) {
	runtime := testDeviceRuntime(t, testutil.Cols{"status": "online"})
	agent := dbfx.Agent(t, "Preview agent", uuidToString(runtime.ID))
	first := dbfx.Issue(t, "Preview source issue", nil)
	second := dbfx.Issue(t, "Unrelated preview issue", nil)
	active := dbfx.Task(t, agent, testutil.Cols{"issue_id": first, "runtime_id": uuidToString(runtime.ID), "status": "running"})
	unrelated := dbfx.Task(t, agent, testutil.Cols{"issue_id": second, "runtime_id": uuidToString(runtime.ID), "status": "running"})
	workspace := uuidToString(runtime.WorkspaceID)
	member, err := testHandler.Queries.GetMemberByUserAndWorkspace(t.Context(), db.GetMemberByUserAndWorkspaceParams{
		WorkspaceID: runtime.WorkspaceID, UserID: runtime.OwnerID,
	})
	require.NoError(t, err)
	command, err := testHandler.localReviewRelay.enqueue(protocol.LocalReviewCommand{
		WorkspaceID: workspace, RuntimeID: uuidToString(runtime.ID), PreviewTaskID: active,
		Action: "environment", Environment: &protocol.EnvironmentCommand{Action: "sandbox_web_test"},
	})
	require.NoError(t, err)
	t.Cleanup(func() {
		relay := testHandler.localReviewRelay
		relay.mu.Lock()
		delete(relay.pending, command.command.ID)
		relay.mu.Unlock()
	})
	get := func(id string) *http.Request {
		r := withURLParam(newRequest(http.MethodGet, "/api/tasks/"+id+"/operation-preview", nil), "taskId", id)
		return r.WithContext(middleware.SetMemberContext(r.Context(), workspace, member))
	}
	var result taskOperationPreview
	testutil.Call(t, testHandler.GetTaskOperationPreview, get(active)).Want(http.StatusOK).JSON(&result)
	require.Equal(t, command.command.ID, result.ID)
	require.Equal(t, "web", result.Kind)
	testutil.Call(t, testHandler.GetTaskOperationPreview, get(unrelated)).Want(http.StatusNoContent)
	dbfx.Exec(t, "UPDATE agent_task_queue SET status = 'completed' WHERE id = $1", active)
	testutil.Call(t, testHandler.GetTaskOperationPreview, get(active)).Want(http.StatusNoContent)
}

func TestTaskOperationPreviewUsesBoundChat(t *testing.T) {
	rt := testDeviceRuntime(t, testutil.Cols{"status": "online"})
	runtimeID := uuidToString(rt.ID)
	agent := dbfx.Agent(t, "Desktop recipient", runtimeID)
	session := dbfx.ChatSession(t, agent)
	binding := protocol.MirrorChatTaskContext{Type: protocol.MirrorChatTaskContextType, Source: protocol.MirrorSourceBinding{
		Resource: protocol.ResourceKey{BackendIdentity: "https://example.test", WorkspaceID: testWorkspaceID, RuntimeID: runtimeID, UID: 501, DisplayID: 1},
		Source:   protocol.MirrorSource{Kind: "physical", SourceID: "display-1"}, Generation: "first", NativeEpoch: "epoch",
	}}
	require.NoError(t, binding.Validate())
	raw, err := json.Marshal(binding)
	require.NoError(t, err)
	task := dbfx.Task(t, agent, testutil.Cols{"runtime_id": runtimeID, "status": "running", "chat_session_id": session, "context": raw})
	member, err := testHandler.Queries.GetMemberByUserAndWorkspace(t.Context(), db.GetMemberByUserAndWorkspaceParams{WorkspaceID: rt.WorkspaceID, UserID: rt.OwnerID})
	require.NoError(t, err)
	req := withURLParam(newRequest(http.MethodGet, "/api/tasks/"+task+"/operation-preview", nil), "taskId", task)
	req = req.WithContext(middleware.SetMemberContext(req.Context(), testWorkspaceID, member))
	var result taskOperationPreview
	testutil.Call(t, testHandler.GetTaskOperationPreview, req).Want(http.StatusOK).JSON(&result)
	require.Equal(t, session, result.ChatSessionID)
	require.Equal(t, "Desktop recipient", result.AgentName)
	require.Equal(t, &binding.Source, result.Source)
}
