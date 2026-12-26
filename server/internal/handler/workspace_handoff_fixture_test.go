package handler

import (
	"context"
	"encoding/json"
	"github.com/multica-ai/multica/server/internal/auth"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/multica-ai/multica/server/internal/middleware"
	"github.com/multica-ai/multica/server/internal/testutil"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/stretchr/testify/require"
)

const workspaceHandoffTestPath = "/api/local-reviews/workspace-handoffs"

type workspaceHandoffHTTPFixture struct {
	t                   *testing.T
	handler             *Handler
	replica             *Handler
	http                http.Handler
	ctx                 context.Context
	token               string
	input               workspaceHandoffStart
	clientSignalBytes   atomic.Int64
	daemonSignalBytes   atomic.Int64
	source, destination workspaceHandoffTestSide
}

type workspaceHandoffTestSide struct {
	host, runtime, resource, path, project string
}

func workspaceHandoffTestHandler() *Handler {
	return &Handler{Queries: testHandler.Queries, TxStarter: testHandler.TxStarter, localReviewRelay: &localReviewRelay{}}
}

func workspaceHandoffTestRouter(h *Handler) http.Handler {
	r := chi.NewRouter()
	r.Use(middleware.Auth(h.Queries, nil, nil))
	r.Use(middleware.RequireWorkspaceMember(h.Queries))
	r.Route("/api/local-reviews", func(r chi.Router) {
		r.Use(RequireHumanActor)
		h.MountWorkspaceHandoffRoutes(r)
	})
	return r
}

func newWorkspaceHandoffHTTPFixture(t *testing.T) *workspaceHandoffHTTPFixture {
	t.Helper()
	return newWorkspaceHandoffHTTPFixtureForEntry(t, false)
}

func newWorkspaceHandoffHTTPFixtureForEntry(t *testing.T, folder bool) *workspaceHandoffHTTPFixture {
	t.Helper()
	h := workspaceHandoffTestHandler()
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	t.Cleanup(cancel)
	f := &workspaceHandoffHTTPFixture{t: t, handler: h, http: workspaceHandoffTestRouter(h), ctx: ctx}
	sourceCapabilities := []string{protocol.DaemonCapabilityWorkspaceTransferDownloadV1, protocol.DaemonCapabilityWorkspaceTransferReceiveV1}
	targetCapabilities := []string{protocol.DaemonCapabilityWorkspaceTransferReceiveV1}
	if folder {
		sourceCapabilities = append(sourceCapabilities, protocol.DaemonCapabilityWorkspaceFolderHandoffV1)
		targetCapabilities = append(targetCapabilities, protocol.DaemonCapabilityWorkspaceFolderHandoffV1)
	}
	f.source = createWorkspaceHandoffTestSide(t, "source", sourceCapabilities)
	f.destination = createWorkspaceHandoffTestSide(t, "destination", targetCapabilities)
	runtime, err := h.Queries.GetAgentRuntime(ctx, parseUUID(f.source.runtime))
	require.NoError(t, err)
	directory := newWorkspaceFileDirectory(runtime, DocumentCommentResource{Kind: "workspace_file", ProjectResourceID: f.source.resource,
		RuntimeID: f.source.runtime, WorkDir: f.source.path, OwnerKind: "project_resource", OwnerID: f.source.resource, ProjectID: f.source.project})
	dbfx.Cleanup(t, "DELETE FROM workspace_file_host_state WHERE workspace_id=$1 AND host_key=$2", testWorkspaceID, directory.hostKey)
	dbfx.Cleanup(t, "DELETE FROM workspace_file_resource WHERE workspace_id=$1 AND directory_key=$2", testWorkspaceID, directory.key)
	entry, target := "source.bin", "copied.bin"
	if folder {
		entry, target = "source-tree", "copied-tree"
	}
	files, err := h.observeWorkspaceFiles(ctx, directory, []workspaceFileObservation{{Path: entry, Directory: folder}}, true)
	require.NoError(t, err)
	f.input = workspaceHandoffStart{ID: uuid.NewString(),
		Source:      workspaceHandoffSource{workspaceHandoffEndpoint: f.source.endpoint(), FileID: uuidToString(files[entry].ID)},
		Destination: workspaceHandoffDestination{workspaceHandoffEndpoint: f.destination.endpoint(), RelativePath: target},
	}
	dbfx.Cleanup(t, "DELETE FROM workspace_handoff WHERE workspace_id=$1 AND id=$2", testWorkspaceID, f.input.ID)
	user, err := h.Queries.GetUser(ctx, parseUUID(testUserID))
	require.NoError(t, err)
	f.token, err = h.issueJWT(user, auth.SessionClientLoginToken)
	require.NoError(t, err)
	return f
}

func createWorkspaceHandoffTestSide(t *testing.T, name string, capabilities []string) workspaceHandoffTestSide {
	t.Helper()
	side := workspaceHandoffTestSide{host: uuid.NewString(), path: t.TempDir(), project: dbfx.Project(t, "handoff "+name)}
	metadata, err := json.Marshal(map[string][]string{"capabilities": capabilities})
	require.NoError(t, err)
	side.runtime = dbfx.Runtime(t, "handoff "+name, testutil.Cols{"daemon_id": side.host, "runtime_mode": "local", "metadata": string(metadata)})
	ref, err := json.Marshal(map[string]string{"local_path": side.path, "daemon_id": side.host})
	require.NoError(t, err)
	side.resource = dbfx.Insert(t, "project_resource", testutil.Cols{"workspace_id": testWorkspaceID, "project_id": side.project,
		"resource_type": "local_directory", "resource_ref": string(ref), "created_by": testUserID})
	return side
}

func (side workspaceHandoffTestSide) endpoint() workspaceHandoffEndpoint {
	return workspaceHandoffEndpoint{RuntimeID: side.runtime, ProjectResourceID: side.resource}
}

func (f *workspaceHandoffHTTPFixture) idPath() string { return "/" + f.input.ID }

func (f *workspaceHandoffHTTPFixture) request(method, path string, body any) *http.Request {
	request := newRequestAsUser("", method, workspaceHandoffTestPath+path, body).WithContext(f.ctx)
	request.Header.Set("Authorization", "Bearer "+f.token)
	return request
}

func (f *workspaceHandoffHTTPFixture) call(method, path string, body any) *httptest.ResponseRecorder {
	response := httptest.NewRecorder()
	request := f.request(method, path, body)
	f.http.ServeHTTP(response, request)
	f.clientSignalBytes.Add(request.ContentLength + int64(response.Body.Len()))
	return response
}

func (f *workspaceHandoffHTTPFixture) async(method, path string, body any) <-chan *httptest.ResponseRecorder {
	responses := make(chan *httptest.ResponseRecorder, 1)
	go func() { responses <- f.call(method, path, body) }()
	return responses
}

func (f *workspaceHandoffHTTPFixture) relayHandler() *Handler {
	if f.replica != nil {
		return f.replica
	}
	return f.handler
}

func (f *workspaceHandoffHTTPFixture) requireNoPendingHandoffProbe(side workspaceHandoffTestSide) {
	f.t.Helper()
	request := testutil.WithURLParams(newDaemonTokenRequest(http.MethodPost, "/relay/claim", nil, testWorkspaceID, side.host), "runtimeId", side.runtime)
	var claimed protocol.LocalReviewClaim
	testutil.Call(f.t, f.relayHandler().ClaimLocalReviewRelay, request).Want(http.StatusOK).JSON(&claimed)
	require.Nil(f.t, claimed.Command)
}

func (f *workspaceHandoffHTTPFixture) claim(side workspaceHandoffTestSide, action string) protocol.LocalReviewCommand {
	return f.claimAs(side, action, "")
}

func (f *workspaceHandoffHTTPFixture) claimAs(side workspaceHandoffTestSide, action, instanceToken string) protocol.LocalReviewCommand {
	f.t.Helper()
	var body any
	if instanceToken != "" {
		body = protocol.LocalReviewClaimRequest{InstanceToken: instanceToken}
	}
	ticker := time.NewTicker(10 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-f.ctx.Done():
			f.t.Fatalf("runtime did not claim %s: %v", action, f.ctx.Err())
		case <-ticker.C:
			request := testutil.WithURLParams(newDaemonTokenRequest(http.MethodPost, "/relay/claim", body, testWorkspaceID, side.host), "runtimeId", side.runtime)
			var claimed protocol.LocalReviewClaim
			response := testutil.Call(f.t, f.relayHandler().ClaimLocalReviewRelay, request).Want(http.StatusOK).JSON(&claimed)
			f.daemonSignalBytes.Add(request.ContentLength + int64(response.Body.Len()))
			if claimed.Command == nil {
				continue
			}
			command := *claimed.Command
			require.Equal(f.t, action, command.Action)
			require.Equal(f.t, testUserID, command.ActorID)
			require.Equal(f.t, testWorkspaceID, command.WorkspaceID)
			require.Equal(f.t, side.runtime, command.RuntimeID)
			require.Equal(f.t, side.resource, command.ProjectResourceID)
			require.Equal(f.t, side.path, command.Path)
			require.Equal(f.t, side.path, command.DirectoryRoot)
			return command
		}
	}
}

func (f *workspaceHandoffHTTPFixture) report(side workspaceHandoffTestSide, command protocol.LocalReviewCommand, result protocol.LocalReviewResult) {
	f.t.Helper()
	result.ClaimToken = command.ClaimToken
	request := newDaemonTokenRequest(http.MethodPost, "/relay/result", result, testWorkspaceID, side.host)
	request = testutil.WithURLParams(request, "runtimeId", side.runtime, "commandId", command.ID)
	response := testutil.Call(f.t, f.relayHandler().ReportLocalReviewRelay, request).Want(http.StatusOK)
	f.daemonSignalBytes.Add(request.ContentLength + int64(response.Body.Len()))
}

func (f *workspaceHandoffHTTPFixture) expect(response *httptest.ResponseRecorder, code int, state string) string {
	f.t.Helper()
	require.Equal(f.t, code, response.Code, response.Body.String())
	require.Equal(f.t, "no-store", response.Header().Get("Cache-Control"))
	var receipt workspaceHandoffResponse
	require.NoError(f.t, json.Unmarshal(response.Body.Bytes(), &receipt))
	require.Equal(f.t, state, receipt.State)
	require.Equal(f.t, f.input.ID, receipt.ID)
	return response.Body.String()
}
