package handler

import (
	"encoding/json"
	"net/http"
	"testing"

	"github.com/google/uuid"
	"github.com/multica-ai/multica/server/internal/middleware"
	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/stretchr/testify/require"
)

func TestWorkspaceE2EReportEvidenceIsScopedToTheRun(t *testing.T) {
	runtime := testDeviceRuntime(t)
	agent := dbfx.Agent(t, "E2E report agent", uuidToString(runtime.ID))
	issue := dbfx.Issue(t, "E2E report issue", testutil.Cols{})
	first := dbfx.Task(t, agent, testutil.Cols{"issue_id": issue, "runtime_id": uuidToString(runtime.ID), "status": "completed"})
	second := dbfx.Task(t, agent, testutil.Cols{"issue_id": issue, "runtime_id": uuidToString(runtime.ID), "status": "completed"})
	report := uuid.NewString()
	t.Cleanup(func() { dbfx.Exec(t, `DELETE FROM workspace_e2e_run WHERE id = $1`, report) })
	payload := json.RawMessage(`{"id":"` + report + `","status":"passed","result":{"sandbox_id":"s-1","screenshot":"cG5n"}}`)
	require.NoError(t, testHandler.Queries.InsertWorkspaceE2ERun(t.Context(), db.InsertWorkspaceE2ERunParams{
		ID: parseUUID(report), WorkspaceID: runtime.WorkspaceID, TaskID: parseUUID(first), AgentID: parseUUID(agent),
		RuntimeID: runtime.ID, Status: "passed", Result: payload,
	}))
	member, err := testHandler.Queries.GetMemberByUserAndWorkspace(t.Context(), db.GetMemberByUserAndWorkspaceParams{
		WorkspaceID: runtime.WorkspaceID, UserID: runtime.OwnerID,
	})
	require.NoError(t, err)
	request := func(task string) *http.Request {
		req := squadScopeReq("", http.MethodGet, "/api/e2e/reports", nil, map[string]string{"taskId": task, "reportId": report})
		return req.WithContext(middleware.SetMemberContext(req.Context(), uuidToString(runtime.WorkspaceID), member))
	}
	var summaries []map[string]any
	testutil.Call(t, testHandler.ListTaskE2EReports, request(first)).Want(http.StatusOK).JSON(&summaries)
	require.Len(t, summaries, 1)
	require.Equal(t, report, summaries[0]["id"])
	require.NotContains(t, summaries[0], "result")
	var detail json.RawMessage
	testutil.Call(t, testHandler.GetTaskE2EReport, request(first)).Want(http.StatusOK).JSON(&detail)
	require.JSONEq(t, string(payload), string(detail))
	testutil.Call(t, testHandler.GetTaskE2EReport, request(second)).Want(http.StatusNotFound)
}
