package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/multica-ai/multica/server/internal/database"
	"github.com/multica-ai/multica/server/internal/middleware"
	"github.com/multica-ai/multica/server/internal/mirror"
	"github.com/multica-ai/multica/server/internal/testutil"
	"github.com/multica-ai/multica/server/internal/workspacereviewpeer"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/pion/webrtc/v4"
	"github.com/redis/go-redis/v9"
	"github.com/stretchr/testify/require"
)

const workspaceReviewPeerTestPath = "/api/local-reviews/workspace-peer"

type workspaceReviewPeerHTTPFixture struct {
	h                   *Handler
	router              http.Handler
	runtime, host, root string
	resource            string
}

func newWorkspaceReviewPeerHTTPFixture(t *testing.T, capability bool) workspaceReviewPeerHTTPFixture {
	t.Helper()
	f := workspaceReviewPeerHTTPFixture{host: uuid.NewString(), root: t.TempDir()}
	metadata := "{}"
	if capability {
		metadata = `{"capabilities":["` + protocol.DaemonCapabilityWorkspaceReviewPeerV1 + `"]}`
	}
	f.runtime = dbfx.Runtime(t, "workspace review peer", testutil.Cols{"daemon_id": f.host, "runtime_mode": "local", "metadata": metadata})
	project := dbfx.Project(t, "workspace review peer project")
	ref, err := json.Marshal(localDirectoryRef{LocalPath: f.root, DaemonID: f.host})
	require.NoError(t, err)
	f.resource = dbfx.Insert(t, "project_resource", testutil.Cols{"workspace_id": testWorkspaceID, "project_id": project,
		"resource_type": "local_directory", "resource_ref": string(ref), "created_by": testUserID})
	f.h = &Handler{Queries: testHandler.Queries, localReviewRelay: &localReviewRelay{}}
	r := chi.NewRouter()
	r.Use(middleware.RequireWorkspaceMember(f.h.Queries))
	r.With(RequireHumanActor).Post(workspaceReviewPeerTestPath, f.h.SignalWorkspaceReviewPeer)
	f.router = r
	return f
}

func (f workspaceReviewPeerHTTPFixture) claim(t *testing.T, ctx context.Context, action string) protocol.LocalReviewCommand {
	return f.claimAs(t, ctx, action, "")
}

func (f workspaceReviewPeerHTTPFixture) claimAs(t *testing.T, ctx context.Context, action, token string) protocol.LocalReviewCommand {
	t.Helper()
	var body any
	if token != "" {
		body = protocol.LocalReviewClaimRequest{InstanceToken: token}
	}
	ticker := time.NewTicker(time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			t.Fatalf("no relay command for %s: %v", action, ctx.Err())
		case <-ticker.C:
			r := testutil.WithURLParams(newDaemonTokenRequest(http.MethodPost, "/relay/claim", body, testWorkspaceID, f.host), "runtimeId", f.runtime)
			var claim protocol.LocalReviewClaim
			testutil.Call(t, f.h.ClaimLocalReviewRelay, r).Want(http.StatusOK).JSON(&claim)
			if claim.Command == nil {
				continue
			}
			command := *claim.Command
			require.Equal(t, action, command.Action)
			require.Equal(t, f.runtime, command.RuntimeID)
			require.Equal(t, testWorkspaceID, command.WorkspaceID)
			require.Equal(t, testUserID, command.ActorID)
			require.Equal(t, f.resource, command.ProjectResourceID)
			require.Equal(t, f.root, command.DirectoryRoot)
			require.Equal(t, f.root, command.Path)
			require.Equal(t, "directory", command.Scope)
			require.Empty(t, command.TaskID)
			require.Empty(t, command.RelativePath)
			require.Empty(t, command.FileID)
			require.NotNil(t, command.WorkspaceReviewPeer)
			return command
		}
	}
}

func (f workspaceReviewPeerHTTPFixture) report(t *testing.T, command protocol.LocalReviewCommand, result protocol.LocalReviewResult) {
	t.Helper()
	result.ClaimToken = command.ClaimToken
	r := testutil.WithURLParams(newDaemonTokenRequest(http.MethodPost, "/relay/result", result, testWorkspaceID, f.host), "runtimeId", f.runtime, "commandId", command.ID)
	testutil.Call(t, f.h.ReportLocalReviewRelay, r).Want(http.StatusOK)
}

func (f workspaceReviewPeerHTTPFixture) send(ctx context.Context, input workspaceReviewPeerRequest) <-chan *httptest.ResponseRecorder {
	return f.sendPath(ctx, workspaceReviewPeerTestPath, input)
}

func (f workspaceReviewPeerHTTPFixture) sendPath(ctx context.Context, path string, input workspaceReviewPeerRequest) <-chan *httptest.ResponseRecorder {
	response := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		r := newRequestAsUser(testUserID, http.MethodPost, path, input).WithContext(ctx)
		w := httptest.NewRecorder()
		f.router.ServeHTTP(w, r)
		response <- w
	}()
	return response
}

func TestWorkspaceReviewPeerHTTPOnlyRelaysAuthorizedSignaling(t *testing.T) {
	verifyWorkspaceReviewPeerHTTP(t, false)
}

func TestWorkspaceReviewPeerHTTPDistinguishesTemporaryRuntimeCapacity(t *testing.T) {
	f := newWorkspaceReviewPeerHTTPFixture(t, true)
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	client, offer, err := workspacereviewpeer.NewOffer(ctx, webrtc.Configuration{})
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, client.Close()) })
	input := workspaceReviewPeerRequest{
		Action: "offer", RuntimeID: f.runtime, ProjectResourceID: f.resource,
		SDP: &protocol.MirrorSessionDescription{Type: "offer", SDP: offer.SDP},
	}
	for _, test := range []struct {
		name, runtimeError, responseCode, retryAfter string
		status                                       int
	}{
		{"capacity", protocol.WorkspaceReviewPeerCapacityReached, "workspace_review_peer_capacity_reached", "2", http.StatusTooManyRequests},
		{"generic", "could not authorize review scope", "workspace_review_peer_unavailable", "", http.StatusConflict},
	} {
		t.Run(test.name, func(t *testing.T) {
			pending := f.send(ctx, input)
			command := f.claim(t, ctx, protocol.WorkspaceReviewPeerOffer)
			f.report(t, command, protocol.LocalReviewResult{Error: test.runtimeError})
			response := <-pending
			require.Equal(t, test.status, response.Code, response.Body.String())
			require.Equal(t, test.retryAfter, response.Header().Get("Retry-After"))
			var failed map[string]string
			require.NoError(t, json.Unmarshal(response.Body.Bytes(), &failed))
			require.Equal(t, test.responseCode, failed["code"])
		})
	}
}

func TestWorkspaceReviewPeerHTTPAdvertisesRelayBackoff(t *testing.T) {
	f := newWorkspaceReviewPeerHTTPFixture(t, true)
	for i := 0; i < localReviewRelayCapacity; i++ {
		_, err := f.h.localReviewRelay.enqueue(protocol.LocalReviewCommand{})
		require.NoError(t, err)
	}
	response := <-f.send(t.Context(), workspaceReviewPeerRequest{
		Action: "offer", RuntimeID: f.runtime, ProjectResourceID: f.resource,
		SDP: &protocol.MirrorSessionDescription{Type: "offer", SDP: "v=0\r\n"},
	})
	require.Equal(t, http.StatusTooManyRequests, response.Code, response.Body.String())
	require.Equal(t, "2", response.Header().Get("Retry-After"))
}

func TestWorkspaceReviewPeerHTTPAcrossRedisReplicas(t *testing.T) {
	verifyWorkspaceReviewPeerHTTP(t, true)
}

func enableWorkspaceRelayAcrossRedis(t *testing.T, requestHandler, daemonHandler *Handler) {
	t.Helper()
	requestNode, daemonNode, _ := newWorkspaceRelayRedisPair(t)
	requestHandler.UseSharedWorkspaceSignals(requestNode)
	daemonHandler.UseSharedWorkspaceSignals(daemonNode)
}

func newWorkspaceRelayRedisPair(t *testing.T) (redis.UniversalClient, redis.UniversalClient, string) {
	t.Helper()
	url := os.Getenv("REDIS_TEST_URL")
	if url == "" {
		t.Skip("REDIS_TEST_URL not configured")
	}
	opts, err := database.NewRedisOptions(database.RedisConfig{
		URL: url, ClusterMode: os.Getenv("REDIS_TEST_CLUSTER_MODE") == "1",
	})
	require.NoError(t, err)
	requestOptions, daemonOptions := *opts, *opts
	requestOptions.ClientName = "workspace-relay-test-" + uuid.NewString()
	requestNode := redis.NewUniversalClient(&requestOptions)
	daemonNode := redis.NewUniversalClient(&daemonOptions)
	t.Cleanup(func() {
		require.NoError(t, requestNode.Close())
		require.NoError(t, daemonNode.Close())
	})
	require.NoError(t, requestNode.Ping(t.Context()).Err())
	return requestNode, daemonNode, requestOptions.ClientName
}

func verifyWorkspaceReviewPeerHTTP(t *testing.T, replicated bool) {
	t.Helper()
	f := newWorkspaceReviewPeerHTTPFixture(t, true)
	daemon := f
	if replicated {
		daemon.h = &Handler{Queries: f.h.Queries, localReviewRelay: &localReviewRelay{}}
		enableWorkspaceRelayAcrossRedis(t, f.h, daemon.h)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	f.h.cfg.MirrorICE = mirror.ICEPlan{TransportPolicy: mirror.NetworkTransportPolicyAll}
	dbfx.Exec(t, "UPDATE agent_runtime SET metadata = $2::jsonb WHERE id = $1", f.runtime,
		`{"capabilities":["workspace-review-peer-v1","workspace-review-peer-affinity-v1","workspace-item-v1","project-workspace-file-operations-v1"]}`)
	client, offer, err := workspacereviewpeer.NewOffer(ctx, webrtc.Configuration{})
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, client.Close()) })
	input := workspaceReviewPeerRequest{
		Action: "offer", RuntimeID: f.runtime, ProjectResourceID: f.resource,
		SDP: &protocol.MirrorSessionDescription{Type: "offer", SDP: offer.SDP},
	}
	path, controlPath, ownerToken := workspaceReviewPeerTestPath, workspaceReviewPeerTestPath, ""
	if replicated {
		path += "?cancel_reads=1&parallel_reads=1&directory_positions=1&history_positions=1&claim_affinity=1"
		ownerToken = strings.Repeat("A", 26)
		controlPath += "?relay_instance=" + protocol.LocalReviewInstance(ownerToken)
	} else {
		path += "?directory_authority=1"
	}
	pending := f.sendPath(ctx, path, input)
	command := daemon.claimAs(t, ctx, protocol.WorkspaceReviewPeerOffer, ownerToken)
	if replicated {
		var duplicate protocol.LocalReviewClaim
		r := testutil.WithURLParams(newDaemonTokenRequest(http.MethodPost, "/relay/claim", nil, testWorkspaceID, f.host), "runtimeId", f.runtime)
		testutil.Call(t, f.h.ClaimLocalReviewRelay, r).Want(http.StatusOK).JSON(&duplicate)
		require.Nil(t, duplicate.Command)
		require.True(t, workspaceReviewPeerClaimActive(t, daemon, command))
		wrong := command
		wrong.ClaimToken = uuid.NewString()
		require.False(t, workspaceReviewPeerClaimActive(t, f, wrong))
	}
	signal := command.WorkspaceReviewPeer
	instance := protocol.LocalReviewInstance(ownerToken)
	require.Equal(t, instance, signal.ClaimantInstance)
	require.Equal(t, offer.SDP, signal.SDP.SDP)
	require.Equal(t, replicated, signal.ParallelReads)
	require.NotNil(t, signal.ICE)
	require.Equal(t, mirror.NetworkTransportPolicyAll, signal.ICE.ICETransportPolicy)

	const metadata = `{"entries":[{"name":"metadata-only-on-peer"}]}`
	const gitMetadata = `{"head":"metadata-only-git-head"}`
	server, answer, err := workspacereviewpeer.NewAnswer(ctx, mirror.ICEConfigFromProtocol(*signal.ICE).Pion(), offer, signal.ParallelReads, func(_ context.Context, req workspacereviewpeer.Request) (json.RawMessage, error) {
		if req.Operation == workspacereviewpeer.GitOverview {
			return json.RawMessage(gitMetadata), nil
		}
		return json.RawMessage(metadata), nil
	})
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, server.Close()) })
	sessionID := uuid.NewString()
	expiresAt := time.Now().UTC().Add(time.Minute)
	daemon.report(t, command, protocol.LocalReviewResult{WorkspaceReviewPeer: &protocol.WorkspaceReviewPeerResult{
		SessionID: sessionID, SDP: &protocol.MirrorSessionDescription{Type: "answer", SDP: answer.SDP}, ExpiresAt: expiresAt,
		RelayInstance:      instance,
		CancelReads:        true,
		ParallelReads:      true,
		DirectoryPositions: true,
		HistoryPositions:   true,
	}, Page: json.RawMessage(metadata), Branches: []string{"do-not-include-relay-result"}})
	w := <-pending
	require.Equal(t, http.StatusOK, w.Code, w.Body.String())
	require.Equal(t, "no-store", w.Header().Get("Cache-Control"))
	var returned protocol.WorkspaceReviewPeerResult
	require.NoError(t, json.Unmarshal(w.Body.Bytes(), &returned))
	require.Equal(t, sessionID, returned.SessionID)
	require.Equal(t, instance, returned.RelayInstance)
	require.Equal(t, expiresAt, returned.ExpiresAt)
	require.NotNil(t, returned.SDP)
	require.Equal(t, replicated, returned.CancelReads)
	require.Equal(t, replicated, returned.ParallelReads)
	require.Equal(t, replicated, returned.DirectoryPositions)
	require.Equal(t, replicated, returned.HistoryPositions)
	var authority struct {
		Directory *struct {
			ID                      string `json:"directory_id"`
			FileOperationsSupported bool   `json:"file_operations_supported"`
		} `json:"directory_authority"`
	}
	require.NoError(t, json.Unmarshal(w.Body.Bytes(), &authority))
	if replicated {
		require.Nil(t, authority.Directory)
	} else {
		runtime, err := f.h.Queries.GetAgentRuntimeForWorkspace(ctx, db.GetAgentRuntimeForWorkspaceParams{
			ID: parseUUID(f.runtime), WorkspaceID: parseUUID(testWorkspaceID),
		})
		require.NoError(t, err)
		expected := newWorkspaceFileDirectory(runtime, DocumentCommentResource{OwnerKind: "project_resource", OwnerID: f.resource, WorkDir: f.root})
		require.NotNil(t, authority.Directory)
		require.Equal(t, expected.key, authority.Directory.ID)
		require.True(t, authority.Directory.FileOperationsSupported)
	}
	if !replicated {
		require.NotContains(t, w.Body.String(), "cancel_reads")
		require.NotContains(t, w.Body.String(), "parallel_reads")
		require.NotContains(t, w.Body.String(), "directory_positions")
		require.NotContains(t, w.Body.String(), "history_positions")
	}
	require.False(t, strings.Contains(w.Body.String(), "metadata-only-on-peer"), "HTTP offer exposed peer metadata")
	require.False(t, strings.Contains(w.Body.String(), "do-not-include-relay-result"), "HTTP offer exposed relay results")
	require.False(t, strings.Contains(w.Body.String(), command.ClaimToken), "HTTP offer exposed claim token")
	require.NoError(t, client.ApplyAnswer(ctx, webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: returned.SDP.SDP}))
	result, err := client.Call(ctx, workspacereviewpeer.Request{Operation: workspacereviewpeer.ListDirectories})
	require.NoError(t, err)
	require.JSONEq(t, metadata, string(result))
	t.Logf("HTTP offer returned %d signaling bytes; real Pion call returned %d metadata bytes", w.Body.Len(), len(result))

	input.Action, input.SessionID, input.SDP = "refresh", sessionID, nil
	dbfx.Exec(t, "UPDATE agent_runtime SET status='offline' WHERE id=$1", f.runtime)
	offline := testutil.Call(t, f.router.ServeHTTP, newRequestAsUser(testUserID, http.MethodPost, workspaceReviewPeerTestPath, input)).Want(http.StatusConflict).Map()
	require.Contains(t, offline["error"], "offline")
	dbfx.Exec(t, "UPDATE agent_runtime SET status='online' WHERE id=$1", f.runtime)
	pending = f.sendPath(ctx, controlPath, input)
	command = daemon.claimAs(t, ctx, protocol.WorkspaceReviewPeerRefresh, ownerToken)
	require.Equal(t, sessionID, command.WorkspaceReviewPeer.SessionID)
	require.Equal(t, instance, command.WorkspaceReviewPeer.ClaimantInstance)
	require.Nil(t, command.WorkspaceReviewPeer.ICE)
	require.Nil(t, command.WorkspaceReviewPeer.SDP)
	refreshAt := expiresAt.Add(time.Second)
	daemon.report(t, command, protocol.LocalReviewResult{WorkspaceReviewPeer: &protocol.WorkspaceReviewPeerResult{SessionID: sessionID, RelayInstance: instance, ExpiresAt: refreshAt},
		Page: json.RawMessage(metadata)})
	w = <-pending
	require.Equal(t, http.StatusOK, w.Code, w.Body.String())
	var refresh map[string]json.RawMessage
	require.NoError(t, json.Unmarshal(w.Body.Bytes(), &refresh))
	if replicated {
		require.Len(t, refresh, 3)
		require.JSONEq(t, `"`+instance+`"`, string(refresh["relay_instance"]))
	} else {
		require.Len(t, refresh, 2)
	}
	require.JSONEq(t, `"`+sessionID+`"`, string(refresh["session_id"]))
	require.Contains(t, refresh, "expires_at")
	require.NotContains(t, w.Body.String(), "metadata-only-on-peer")
	gitResult, err := client.Call(ctx, workspacereviewpeer.Request{Operation: workspacereviewpeer.GitOverview})
	require.NoError(t, err)
	require.JSONEq(t, gitMetadata, string(gitResult))
	t.Logf("HTTP refresh returned %d signaling bytes; the same Pion channel returned %d Git metadata bytes", w.Body.Len(), len(gitResult))

	input.Action = "close"
	pending = f.sendPath(ctx, controlPath, input)
	command = daemon.claimAs(t, ctx, protocol.WorkspaceReviewPeerClose, ownerToken)
	require.Equal(t, sessionID, command.WorkspaceReviewPeer.SessionID)
	require.NoError(t, server.Close())
	daemon.report(t, command, protocol.LocalReviewResult{WorkspaceReviewPeer: &protocol.WorkspaceReviewPeerResult{SessionID: sessionID, RelayInstance: instance, ExpiresAt: time.Now()}})
	w = <-pending
	require.Equal(t, http.StatusNoContent, w.Code, w.Body.String())
	require.Empty(t, w.Body.String())
	select {
	case <-client.Done():
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}

	pending = f.sendPath(ctx, controlPath, input)
	command = daemon.claimAs(t, ctx, protocol.WorkspaceReviewPeerClose, ownerToken)
	daemon.report(t, command, protocol.LocalReviewResult{Error: "internal daemon detail for expired session"})
	w = <-pending
	require.Equal(t, http.StatusConflict, w.Code)
	require.NotContains(t, w.Body.String(), "internal daemon detail")
	t.Log("refresh and close carried the same exact trusted scope; a replayed close disclosed no runtime details")

	if replicated {
		canceledCtx, stop := context.WithCancel(ctx)
		defer stop()
		pending = f.sendPath(canceledCtx, controlPath, input)
		command = daemon.claimAs(t, ctx, protocol.WorkspaceReviewPeerClose, ownerToken)
		stop()
		w = <-pending
		require.Equal(t, http.StatusGatewayTimeout, w.Code)
		require.False(t, workspaceReviewPeerClaimActive(t, daemon, command))
		r := testutil.WithURLParams(newDaemonTokenRequest(http.MethodPost, "/relay/result",
			protocol.LocalReviewResult{ClaimToken: command.ClaimToken}, testWorkspaceID, f.host), "runtimeId", f.runtime, "commandId", command.ID)
		testutil.Call(t, daemon.h.ReportLocalReviewRelay, r).Want(http.StatusGone)
		t.Log("separate API handlers shared claim, status and result; cancellation removed the claim before a late report")
	}
}

func workspaceReviewPeerClaimActive(t *testing.T, daemon workspaceReviewPeerHTTPFixture, command protocol.LocalReviewCommand) bool {
	t.Helper()
	body := protocol.LocalReviewStatusRequest{ClaimToken: command.ClaimToken}
	r := testutil.WithURLParams(newDaemonTokenRequest(http.MethodPost, "/relay/status", body, testWorkspaceID, daemon.host),
		"runtimeId", daemon.runtime, "commandId", command.ID)
	var result protocol.LocalReviewStatus
	testutil.Call(t, daemon.h.LocalReviewRelayStatus, r).Want(http.StatusOK).JSON(&result)
	require.NotNil(t, result.Active)
	return *result.Active
}

func TestWorkspaceReviewPeerHTTPRejectsInvalidScopeAndCompatibility(t *testing.T) {
	f := newWorkspaceReviewPeerHTTPFixture(t, false)
	valid := workspaceReviewPeerRequest{Action: "offer", RuntimeID: f.runtime, ProjectResourceID: f.resource,
		SDP: &protocol.MirrorSessionDescription{Type: "offer", SDP: "v=0\r\n"}}
	legacy := testutil.Call(t, f.router.ServeHTTP, newRequestAsUser(testUserID, http.MethodPost, workspaceReviewPeerTestPath, valid)).Want(http.StatusNotImplemented).Map()
	require.Equal(t, "workspace_review_peer_unsupported", legacy["code"])

	outsider := dbfx.User(t, "workspace peer other", "workspace-peer-other@example.test")
	dbfx.Member(t, testWorkspaceID, outsider, "member")
	otherWorkspace := dbfx.Workspace(t, "workspace peer other workspace", "workspace-peer-"+uuid.NewString())
	dbfx.Member(t, otherWorkspace, testUserID, "owner")
	wrongTenant := newRequestAsUser(testUserID, http.MethodPost, workspaceReviewPeerTestPath, valid)
	wrongTenant.Header.Set("X-Workspace-ID", otherWorkspace)
	testutil.Call(t, f.router.ServeHTTP, wrongTenant).Want(http.StatusNotFound)
	for _, action := range []string{"offer", "refresh", "close"} {
		request := valid
		request.Action = action
		if action != "offer" {
			request.SessionID, request.SDP = uuid.NewString(), nil
		}
		r := newRequestAsUser(outsider, http.MethodPost, workspaceReviewPeerTestPath, request)
		testutil.Call(t, f.router.ServeHTTP, r).Want(http.StatusNotFound)
	}
	task := newRequestAsUser(testUserID, http.MethodPost, workspaceReviewPeerTestPath, valid)
	task.Header.Set("X-Actor-Source", "task_token")
	testutil.Call(t, f.router.ServeHTTP, task).Want(http.StatusForbidden)

	body, err := json.Marshal(valid)
	require.NoError(t, err)
	for _, invalid := range []string{
		strings.Replace(string(body), `"action":"offer"`, `"action":"offer","action":"offer"`, 1),
		strings.Replace(string(body), `"action":"offer"`, `"Action":"offer"`, 1),
		strings.Replace(string(body), `"action":"offer"`, `"action":"offer","ice":{}`, 1),
		strings.Replace(string(body), `"action":"offer"`, `"action":"offer","directory_root":"/foreign"`, 1),
		strings.Replace(string(body), `"action":"offer"`, `"action":"offer","path":"/workspace/../foreign"`, 1),
		strings.Replace(string(body), `"type":"offer"`, `"type":"offer","extra":"ice"`, 1),
		strings.Replace(string(body), `"type":"offer"`, `"type":null`, 1),
		string(body) + "{}",
	} {
		r := httptest.NewRequest(http.MethodPost, workspaceReviewPeerTestPath, strings.NewReader(invalid))
		r.Header.Set("X-User-ID", testUserID)
		r.Header.Set("X-Workspace-ID", testWorkspaceID)
		testutil.Call(t, f.router.ServeHTTP, r).Want(http.StatusBadRequest)
	}
	for _, action := range []string{protocol.WorkspaceReviewPeerOffer, protocol.WorkspaceReviewPeerRefresh, protocol.WorkspaceReviewPeerClose} {
		r := newRequestAsUser(testUserID, http.MethodPost, "/api/local-reviews/execute", map[string]string{"action": action, "task_id": uuid.NewString(), "target": "main"})
		testutil.Call(t, f.h.ForwardLocalReview, r).Want(http.StatusBadRequest)
	}
	t.Log("old runtime, unauthorized owner, machine credential, smuggled control fields, and generic execute were refused")
}
