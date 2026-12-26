package handler

import (
	"encoding/json"
	"github.com/multica-ai/multica/server/internal/auth"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/multica-ai/multica/server/internal/testutil"
	"github.com/stretchr/testify/require"
)

func TestWorkspaceGitHandoffHTTPRejectsUnauthenticatedAndRevokedReceiptAccess(t *testing.T) {
	f := newWorkspaceGitHandoffHTTPFixture(t)
	unauthenticated := newRequestAsUser("", http.MethodPost, workspaceGitHandoffTestPath, f.gitInput).WithContext(f.ctx)
	response := httptest.NewRecorder()
	f.http.ServeHTTP(response, unauthenticated)
	require.Equal(t, http.StatusUnauthorized, response.Code, response.Body.String())
	f.startGitFixturePeers()
	other := dbfx.User(t, "Git handoff other actor", "git-other-"+uuid.NewString()+"@example.test")
	dbfx.Member(t, testWorkspaceID, other, "member")
	otherRuntimeOwner, err := f.handler.Queries.GetUser(f.ctx, parseUUID(other))
	require.NoError(t, err)
	otherToken, err := f.handler.issueJWT(otherRuntimeOwner, auth.SessionClientLoginToken)
	require.NoError(t, err)
	otherWorkspace := dbfx.Workspace(t, "Git handoff other tenant", "git-handoff-"+uuid.NewString())
	dbfx.Member(t, otherWorkspace, testUserID, "owner")

	for _, method := range []string{http.MethodGet, http.MethodDelete} {
		for _, invalid := range []struct{ header, value string }{
			{"Authorization", "Bearer " + otherToken}, {"X-Workspace-ID", otherWorkspace},
		} {
			request := newRequestAsUser("", method, workspaceGitHandoffTestPath+f.gitPath(), nil).WithContext(f.ctx)
			request.Header.Set("Authorization", "Bearer "+f.token)
			request.Header.Set(invalid.header, invalid.value)
			response := httptest.NewRecorder()
			f.http.ServeHTTP(response, request)
			require.Equal(t, http.StatusNotFound, response.Code, response.Body.String())
		}
	}

	dbfx.Exec(t, "UPDATE agent_runtime SET owner_id=$1 WHERE id=$2", other, f.destination.runtime)
	for _, method := range []string{http.MethodGet, http.MethodDelete} {
		response := f.callGit(method, f.gitPath(), nil)
		require.Equal(t, http.StatusNotFound, response.Code, response.Body.String())
	}
	require.Nil(t, f.handler.localReviewRelay.claim(testWorkspaceID, f.destination.runtime).Command)
	t.Log("unauthenticated start, unrelated actor, foreign tenant, and previous target owner did not access or cancel the owned transfer")
}

func TestWorkspaceGitHandoffHTTPRejectsClientRepoURLAndExistingFileHandoff(t *testing.T) {
	f := newWorkspaceGitHandoffHTTPFixture(t)
	var body map[string]json.RawMessage
	require.NoError(t, json.Unmarshal(mustMarshalGitHandoffTest(t, f.gitInput), &body))
	body["repo_url"] = json.RawMessage(`"https://untrusted.invalid/repo.git"`)
	require.Equal(t, http.StatusBadRequest, f.callGit(http.MethodPost, "", body).Code)

	dbfx.Insert(t, "workspace_handoff", testutil.Cols{
		"id": f.gitInput.ID, "workspace_id": testWorkspaceID, "actor_id": testUserID,
		"source_binding": "{}", "destination_binding": "{}", "request_hash": "file-fingerprint",
		"expires_at": time.Now().Add(time.Minute),
	})
	for _, method := range []string{http.MethodGet, http.MethodDelete} {
		require.Equal(t, http.StatusNotFound, f.callGit(method, f.gitPath(), nil).Code)
	}
	require.Equal(t, http.StatusConflict, f.callGit(http.MethodPost, "", f.gitInput).Code)
	require.Equal(t, workspaceHandoffStarting, f.row().State)
}
