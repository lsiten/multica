package handler

import (
	"net/http"
	"testing"

	"github.com/google/uuid"
	"github.com/multica-ai/multica/server/internal/testutil"
)

func TestDeleteWorkspaceRemovesHandoffsAndSandboxTesting(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	wsID := dbfx.Workspace(t, "Handoff and device teardown", "handoff-device-teardown-"+uuid.NewString())
	fx := testutil.New(testPool, wsID, testUserID)
	fx.Member(t, wsID, testUserID, "owner")
	runtimeID := fx.Runtime(t, "Test runtime")
	agentID := fx.Agent(t, "Test agent", runtimeID)
	taskID := fx.Task(t, agentID, testutil.Cols{"runtime_id": runtimeID, "status": "completed"})
	deviceID := uuid.NewString()
	tables := []string{"workspace_handoff", "workspace_test_device_lease", "workspace_test_device_approval_use", "workspace_e2e_run", "workspace_test_device"}
	for _, table := range tables {
		fx.Cleanup(t, "DELETE FROM "+table+" WHERE workspace_id = $1", wsID)
	}
	seedRow(t, `INSERT INTO workspace_handoff (workspace_id, actor_id, id, request_hash, source_binding, destination_binding, expires_at)
		VALUES ($1, $2, gen_random_uuid(), 'handoff-fixture', '{}', '{}', now() + interval '1 hour')`, wsID, testUserID)
	seedRow(t, `INSERT INTO workspace_test_device (id, workspace_id, runtime_id, fingerprint, backend, platform, kind, name, presence, last_observed_at)
		VALUES ($1, $2, $3, 'delete-fixture', 'native', 'ios', 'simulator', 'Fixture device', 'offline', now())`, deviceID, wsID, runtimeID)
	seedRow(t, `INSERT INTO workspace_test_device_lease (workspace_id, device_id, lease_id, task_id, agent_id, policy_revision, application, operations, expires_at)
		VALUES ($1, $2, gen_random_uuid(), $3, $4, 0, 'fixture', ARRAY['snapshot'], now() + interval '1 hour')`, wsID, deviceID, taskID, agentID)
	seedRow(t, `INSERT INTO workspace_test_device_approval_use (workspace_id, request_id) VALUES ($1, gen_random_uuid())`, wsID)
	seedRow(t, `INSERT INTO workspace_e2e_run (id, workspace_id, task_id, agent_id, runtime_id, device_id, status, result)
		VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, 'passed', '{}')`, wsID, taskID, agentID, runtimeID, deviceID)

	req := withURLParam(newRequest(http.MethodDelete, "/api/workspaces/"+wsID, nil), "id", wsID)
	testutil.Call(t, testHandler.DeleteWorkspace, req).Want(http.StatusNoContent)
	for _, table := range tables {
		assertGone(t, table, "WHERE workspace_id = $1", wsID)
	}
}
