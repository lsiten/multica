package main

import (
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/auth"
	"github.com/multica-ai/multica/server/internal/testutil"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/stretchr/testify/require"
)

func TestLocalReviewBoundedFileClaimMountedRouteRequiresRuntimeOwner(t *testing.T) {
	dbfx := testutil.New(testPool, testWorkspaceID, testUserID)
	runtimeID := dbfx.Runtime(t, "bounded file claim runtime")
	path := "/api/daemon/runtimes/" + runtimeID + "/local-reviews/relay/claim-file-reads"
	anonymous, err := http.Post(testServer.URL+path, "application/json", strings.NewReader(`{}`))
	require.NoError(t, err)
	require.NoError(t, anonymous.Body.Close())
	require.Equal(t, http.StatusUnauthorized, anonymous.StatusCode)

	owned := authRequest(t, http.MethodPost, path, struct{}{})
	require.Equal(t, http.StatusOK, owned.StatusCode)
	var claim protocol.LocalReviewClaim
	readJSON(t, owned, &claim)
	require.Nil(t, claim.Command)
}

func TestWorkspaceReviewPeerMountedRouteRequiresHumanAuth(t *testing.T) {
	const path = "/api/local-reviews/workspace-peer"
	anonymous, err := http.Post(testServer.URL+path, "application/json", strings.NewReader(`{}`))
	require.NoError(t, err)
	require.NoError(t, anonymous.Body.Close())
	require.Equal(t, http.StatusUnauthorized, anonymous.StatusCode)

	human := authRequest(t, http.MethodPost, path, struct{}{})
	require.NoError(t, human.Body.Close())
	require.Equal(t, http.StatusBadRequest, human.StatusCode)

	dbfx := testutil.New(testPool, testWorkspaceID, testUserID)
	runtimeID := dbfx.Runtime(t, "review signaling runtime")
	agentID := dbfx.Agent(t, "review signaling agent", runtimeID)
	taskID := dbfx.Task(t, agentID, testutil.Cols{"runtime_id": runtimeID})
	token, err := auth.GenerateAgentTaskToken()
	require.NoError(t, err)
	dbfx.Insert(t, "task_token", testutil.Cols{
		"token_hash": auth.HashToken(token), "task_id": taskID, "agent_id": agentID,
		"workspace_id": testWorkspaceID, "user_id": testUserID, "expires_at": time.Now().Add(time.Minute),
	})
	request, err := http.NewRequestWithContext(t.Context(), http.MethodPost, testServer.URL+path, strings.NewReader(`{}`))
	require.NoError(t, err)
	request.Header.Set("Authorization", "Bearer "+token)
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("X-Actor-Source", "member")
	machine, err := http.DefaultClient.Do(request)
	require.NoError(t, err)
	require.NoError(t, machine.Body.Close())
	require.Equal(t, http.StatusForbidden, machine.StatusCode)
	t.Log("production router returned anonymous 401, human payload validation 400, and authoritative task credential 403")
}
