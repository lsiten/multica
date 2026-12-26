package handler

import (
	"crypto/sha256"
	"encoding/json"
	"github.com/multica-ai/multica/server/internal/auth"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/google/uuid"
	"github.com/multica-ai/multica/server/internal/workspacetransfer"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/stretchr/testify/require"
)

func TestWorkspaceHandoffHTTPRejectsUnboundActorsAndRoots(t *testing.T) {
	f := newWorkspaceHandoffHTTPFixture(t)
	other := dbfx.User(t, "handoff unrelated actor", "handoff-actor-"+uuid.NewString()+"@example.test")
	dbfx.Member(t, testWorkspaceID, other, "member")
	otherUser, err := f.handler.Queries.GetUser(f.ctx, parseUUID(other))
	require.NoError(t, err)
	token, err := f.handler.issueJWT(otherUser, auth.SessionClientLoginToken)
	require.NoError(t, err)
	otherWorkspace := dbfx.Workspace(t, "handoff other tenant", "handoff-"+uuid.NewString())
	dbfx.Member(t, otherWorkspace, testUserID, "owner")

	unauthenticated := f.request(http.MethodPost, "", f.input)
	unauthenticated.Header.Del("Authorization")
	response := httptest.NewRecorder()
	f.http.ServeHTTP(response, unauthenticated)
	require.Equal(t, http.StatusUnauthorized, response.Code, response.Body.String())
	wrongTenant := f.request(http.MethodPost, "", f.input)
	wrongTenant.Header.Set("X-Workspace-ID", otherWorkspace)
	response = httptest.NewRecorder()
	f.http.ServeHTTP(response, wrongTenant)
	require.Equal(t, http.StatusNotFound, response.Code, response.Body.String())
	wrongRuntime := f.input
	wrongRuntime.Destination.RuntimeID = f.source.runtime
	require.Equal(t, http.StatusNotFound, f.call(http.MethodPost, "", wrongRuntime).Code)
	sameHost := f.input
	sameHost.Destination.workspaceHandoffEndpoint = f.source.endpoint()
	response = f.call(http.MethodPost, "", sameHost)
	require.Equal(t, http.StatusConflict, response.Code)
	require.Contains(t, response.Body.String(), "workspace_handoff_same_host")
	traversal := f.input
	traversal.Destination.RelativePath = "../unbound.bin"
	require.Equal(t, http.StatusBadRequest, f.call(http.MethodPost, "", traversal).Code)
	invalidSource := f.input
	invalidSource.Source.FileID = uuid.NewString()
	require.Equal(t, http.StatusConflict, f.call(http.MethodPost, "", invalidSource).Code)
	for _, side := range []workspaceHandoffTestSide{f.source, f.destination} {
		require.Nil(t, f.handler.localReviewRelay.claim(testWorkspaceID, side.runtime).Command, "invalid requests admitted a peer command")
	}

	f.startSimulatedPeers()
	for _, method := range []string{http.MethodGet, http.MethodDelete} {
		wrongTenant := f.request(method, f.idPath(), nil)
		wrongTenant.Header.Set("X-Workspace-ID", otherWorkspace)
		response = httptest.NewRecorder()
		f.http.ServeHTTP(response, wrongTenant)
		require.Equal(t, http.StatusNotFound, response.Code, response.Body.String())
		wrongActor := f.request(method, f.idPath(), nil)
		wrongActor.Header.Set("Authorization", "Bearer "+token)
		response = httptest.NewRecorder()
		f.http.ServeHTTP(response, wrongActor)
		require.Equal(t, http.StatusNotFound, response.Code, response.Body.String())
	}
	dbfx.Exec(t, "UPDATE agent_runtime SET owner_id=$1 WHERE id=$2", other, f.destination.runtime)
	for _, method := range []string{http.MethodGet, http.MethodDelete} {
		response = f.call(method, f.idPath(), nil)
		require.Equal(t, http.StatusNotFound, response.Code, response.Body.String())
	}
	require.Nil(t, f.handler.localReviewRelay.claim(testWorkspaceID, f.destination.runtime).Command, "a revoked destination owner polled or canceled the peer")
	t.Log("HTTP auth denied missing identity, tenant mismatch, wrong actor/runtime, same host, and a revoked destination owner")
}

func TestWorkspaceHandoffHTTPRechecksDestinationBeforeReleasingBytes(t *testing.T) {
	f := newWorkspaceHandoffHTTPFixture(t)
	start := f.async(http.MethodPost, "", f.input)
	source := f.claim(f.source, protocol.WorkspaceTransferOffer)
	f.report(f.source, source, protocol.LocalReviewResult{WorkspaceTransfer: makeWorkspaceHandoffTestOffer("v=0\r\n", workspacetransfer.Manifest{SHA256: sha256.Sum256(nil)})})
	target := f.claim(f.destination, protocol.WorkspaceTransferReceiveOffer)
	ref, err := json.Marshal(map[string]string{"local_path": t.TempDir(), "daemon_id": f.destination.host})
	require.NoError(t, err)
	dbfx.Exec(t, "UPDATE project_resource SET resource_ref=$1 WHERE id=$2", string(ref), f.destination.resource)
	f.report(f.destination, target, protocol.LocalReviewResult{WorkspaceTransferReceive: makeWorkspaceHandoffTestAnswer("v=0\r\n")})
	sourceCancel := f.claim(f.source, protocol.WorkspaceTransferCancel)
	targetCancel := f.claim(f.destination, protocol.WorkspaceTransferReceiveCancel)
	require.Equal(t, "source-session", sourceCancel.WorkspaceTransfer.SessionID)
	require.Equal(t, "destination-session", targetCancel.WorkspaceTransferReceive.SessionID)
	f.report(f.source, sourceCancel, protocol.LocalReviewResult{})
	f.report(f.destination, targetCancel, workspaceHandoffTestReceipt(protocol.WorkspaceTransferReceiveCanceled))
	f.expect(<-start, http.StatusOK, workspaceHandoffFailed)
	t.Log("destination root changed after its offer; both scoped sessions were canceled before the source received an answer")
}
