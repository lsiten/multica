//go:build linux || darwin

package handler

import (
	"context"
	"encoding/json"
	"github.com/multica-ai/multica/server/internal/auth"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/multica-ai/multica/server/internal/daemon/workspacefiles"
	"github.com/multica-ai/multica/server/internal/middleware"
	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/stretchr/testify/require"
)

const projectWorkspaceFileTestPath = "/api/local-reviews/execute"

type projectWorkspaceFileHTTPFixture struct {
	relay   workspaceHandoffHTTPFixture
	command protocol.LocalReviewCommand
	files   workspacefiles.Scope
}

func TestProjectWorkspaceFileHTTPOperationsUseAdmittedIdentityAndReceipts(t *testing.T) {
	f := newProjectWorkspaceFileHTTPFixture(t, true)
	f.apply("create-folder", protocol.WorkspaceFileOperation{Kind: protocol.WorkspaceCreateDirectory, Path: "notes"})
	created := f.apply("create-file", protocol.WorkspaceFileOperation{Kind: protocol.WorkspaceCreateFile, Path: "notes/one.md", Content: "registered bytes"})
	require.NotEmpty(t, created.FileID)
	req := f.command
	req.Action = "workspace_files"
	read := f.async(req)
	claim := f.relay.claim(f.relay.source, "workspace_files")
	f.reportPage(claim, projectWorkspaceFileListing(t, f.command.Path, "notes/one.md"))
	page := projectWorkspaceFileResponse(t, <-read)
	require.Contains(t, string(page), created.FileID)
	require.Contains(t, string(page), `"file_operation_identity_supported":true`)
	require.Contains(t, string(page), `"file_edit_identity_supported":false`)

	rename := protocol.WorkspaceFileOperation{Kind: protocol.WorkspaceMove, Path: "notes/one.md", Destination: "notes/two.md", ExpectedFileID: created.FileID}
	stale := rename
	stale.ExpectedFileID = uuid.NewString()
	response := f.call(f.operation("stale-identity", stale))
	require.Equal(t, http.StatusConflict, response.Code, response.Body.String())
	require.Contains(t, response.Body.String(), "workspace_file_unavailable")
	f.requireIdle()

	renamed := f.apply("rename", rename)
	require.Equal(t, created.FileID, renamed.FileID)
	remove := protocol.WorkspaceFileOperation{Kind: protocol.WorkspaceTrash, Path: "notes/two.md", ExpectedFileID: created.FileID}
	deleted := f.apply("trash", remove)
	require.Equal(t, created.FileID, deleted.FileID)
	require.NoFileExists(t, filepath.Join(f.command.Path, "notes/two.md"))

	req.Action = "workspace_trash"
	trash := f.async(req)
	claim = f.relay.claim(f.relay.source, "workspace_trash")
	listing, err := workspacefiles.ListTrash(t.Context(), f.files, workspacefiles.TrashPageRequest{Limit: 100})
	require.NoError(t, err)
	listing.Path = f.command.Path
	encoded, err := json.Marshal(listing)
	require.NoError(t, err)
	f.reportPage(claim, encoded)
	var pageTrash protocol.WorkspaceTrashPage
	require.NoError(t, json.Unmarshal(projectWorkspaceFileResponse(t, <-trash), &pageTrash))
	require.Len(t, pageTrash.Entries, 1)
	require.Equal(t, deleted.RecoveryID, pageTrash.Entries[0].RecoveryID)

	restore := protocol.WorkspaceFileOperation{Kind: protocol.WorkspaceRestore, Path: "notes/restored.md", RecoveryID: deleted.RecoveryID}
	original := f.relay.source
	alias := dbfx.Insert(t, "project_resource", map[string]any{
		"workspace_id": testWorkspaceID, "project_id": dbfx.Project(t, "project file alias"), "resource_type": "local_directory",
		"resource_ref": projectWorkspaceFileRef(t, original), "created_by": testUserID,
	})
	aliasRestore := f.operation("alias-restore", restore)
	aliasRestore.ProjectResourceID = alias
	response = f.call(aliasRestore)
	require.Equal(t, http.StatusConflict, response.Code, response.Body.String())
	aliasReplay := f.operation("trash", remove)
	aliasReplay.ProjectResourceID = alias
	response = f.call(aliasReplay)
	require.Equal(t, http.StatusConflict, response.Code, response.Body.String())
	f.requireIdle()

	restored := f.apply("restore", restore)
	require.Equal(t, created.FileID, restored.FileID)
	content, err := os.ReadFile(filepath.Join(f.command.Path, "notes/restored.md"))
	require.NoError(t, err)
	require.Equal(t, "registered bytes", string(content))
	replay := projectWorkspaceFileResponse(t, f.call(f.operation("restore", restore)))
	require.Contains(t, string(replay), created.FileID)
	dbfx.Exec(t, "UPDATE agent_runtime SET status = 'offline' WHERE id = $1", original.runtime)
	offlineReplay := projectWorkspaceFileResponse(t, f.call(f.operation("restore", restore)))
	require.JSONEq(t, string(replay), string(offlineReplay))
	offlineCreate := f.operation("offline-create", protocol.WorkspaceFileOperation{Kind: protocol.WorkspaceCreateFile, Path: "after-offline.md"})
	refused := f.call(offlineCreate)
	require.Equal(t, http.StatusConflict, refused.Code, refused.Body.String())
	require.Contains(t, refused.Body.String(), "directory runtime is offline")
	require.NoFileExists(t, filepath.Join(f.command.Path, "after-offline.md"))
	f.requireIdle()
	other := dbfx.User(t, "different project runtime actor", "project-file-"+uuid.NewString()+"@example.test")
	dbfx.Member(t, testWorkspaceID, other, "member")
	member, err := f.relay.handler.Queries.GetUser(f.relay.ctx, parseUUID(other))
	require.NoError(t, err)
	token, err := f.relay.handler.issueJWT(member, auth.SessionClientLoginToken)
	require.NoError(t, err)
	foreign := f.request(f.operation("foreign-create", protocol.WorkspaceFileOperation{Kind: protocol.WorkspaceCreateFile, Path: "foreign.md"}))
	foreign.Header.Set("Authorization", "Bearer "+token)
	recorder := httptest.NewRecorder()
	f.relay.http.ServeHTTP(recorder, foreign)
	require.Equal(t, http.StatusNotFound, recorder.Code)
	require.NoFileExists(t, filepath.Join(f.command.Path, "foreign.md"))
	f.requireIdle()
	t.Log("registered operations kept file identity through rename, trash and restore, and an offline receipt replay dispatched no work")
}

func TestProjectWorkspaceFileMetadataMutationsAcrossRedisReplicas(t *testing.T) {
	f := newProjectWorkspaceFileHTTPFixture(t, true)
	f.relay.replica = workspaceHandoffTestHandler()
	enableWorkspaceRelayAcrossRedis(t, f.relay.handler, f.relay.replica)

	created := f.apply("empty-file", protocol.WorkspaceFileOperation{Kind: protocol.WorkspaceCreateFile, Path: "original.md"})
	const fileBody = "content stays on the runtime"
	require.NoError(t, f.files.Working.WriteFile("original.md", []byte(fileBody), 0o600))
	rename := protocol.WorkspaceFileOperation{Kind: protocol.WorkspaceMove, Path: "original.md", Destination: "renamed.md", ExpectedFileID: created.FileID}
	input := f.operation("rename-after-disconnect", rename)
	input.Comment, input.EditNew, input.Message = fileBody, fileBody, fileBody
	request := f.request(input)
	clientContext, disconnect := context.WithCancel(request.Context())
	defer disconnect()
	response := httptest.NewRecorder()
	done := make(chan struct{})
	go func() {
		defer close(done)
		f.relay.http.ServeHTTP(response, request.WithContext(clientContext))
	}()
	command := f.relay.claim(f.relay.source, "file_operation")
	require.Equal(t, input.CommandID, command.CommandID)
	require.NotEmpty(t, command.FileOperationID)
	require.Equal(t, rename, *command.FileOperation)
	wire, err := json.Marshal(command)
	require.NoError(t, err)
	require.NotContains(t, string(wire), fileBody)
	disconnect()
	receipt, err := workspacefiles.Apply(f.relay.ctx, f.files, workspacefiles.Request{
		CommandID: command.CommandID, OperationID: command.FileOperationID, ActorID: command.ActorID, Operation: *command.FileOperation,
	})
	require.NoError(t, err)
	page, err := json.Marshal(struct {
		protocol.WorkspaceFileOperationResult
		Content string `json:"content"`
	}{receipt, fileBody})
	require.NoError(t, err)
	f.reportPage(command, page)
	select {
	case <-done:
	case <-f.relay.ctx.Done():
		t.Fatal("the admitted operation did not settle after the client disconnected")
	}
	replayed := f.call(input)
	saved := projectWorkspaceFileResponse(t, replayed)
	require.JSONEq(t, string(projectWorkspaceFileResponse(t, response)), string(saved))
	require.Contains(t, string(saved), created.FileID)
	require.NotContains(t, string(saved), fileBody)
	t.Logf("admitted rename claim carried %d serialized bytes; replayed HTTP result carried %d bytes", len(wire), replayed.Body.Len())

	deleted := f.apply("trash", protocol.WorkspaceFileOperation{Kind: protocol.WorkspaceTrash, Path: "renamed.md", ExpectedFileID: created.FileID})
	trash := f.command
	trash.Action = "workspace_trash"
	read := f.async(trash)
	listCommand := f.relay.claim(f.relay.source, "workspace_trash")
	listing, err := workspacefiles.ListTrash(f.relay.ctx, f.files, workspacefiles.TrashPageRequest{Limit: 100})
	require.NoError(t, err)
	listing.Path = f.command.Path
	page, err = json.Marshal(listing)
	require.NoError(t, err)
	f.reportPage(listCommand, page)
	require.Contains(t, string(projectWorkspaceFileResponse(t, <-read)), deleted.RecoveryID)

	conflictBody := "another file"
	require.NoError(t, f.files.Working.WriteFile("renamed.md", []byte(conflictBody), 0o600))
	occupied := f.operation("occupied-restore", protocol.WorkspaceFileOperation{Kind: protocol.WorkspaceRestore, Path: "renamed.md", RecoveryID: deleted.RecoveryID})
	rejection := f.async(occupied)
	command = f.relay.claim(f.relay.source, "file_operation")
	_, err = workspacefiles.Apply(f.relay.ctx, f.files, workspacefiles.Request{
		CommandID: command.CommandID, OperationID: command.FileOperationID, ActorID: command.ActorID, Operation: *command.FileOperation,
	})
	require.ErrorIs(t, err, workspacefiles.ErrOperationRejected)
	require.ErrorIs(t, err, workspacefiles.ErrDestinationExists)
	f.relay.report(f.relay.source, command, protocol.LocalReviewResult{
		Error: workspacefiles.ErrDestinationExists.Error(), FileOperationRejected: true, FileOperationDestinationExists: true,
	})
	refused := <-rejection
	require.Equal(t, http.StatusConflict, refused.Code)
	require.Contains(t, refused.Body.String(), `"reason":"destination_exists"`)
	require.JSONEq(t, refused.Body.String(), f.call(occupied).Body.String())
	occupant, err := f.files.Working.ReadFile("renamed.md")
	require.NoError(t, err)
	require.Equal(t, conflictBody, string(occupant))

	f.apply("restore", protocol.WorkspaceFileOperation{Kind: protocol.WorkspaceRestore, Path: "restored.md", RecoveryID: deleted.RecoveryID})
	body, err := os.ReadFile(filepath.Join(f.command.Path, "restored.md"))
	require.NoError(t, err)
	require.Equal(t, fileBody, string(body))

	// The compatibility path must keep file content out of the shared signal queue.
	withContent := protocol.WorkspaceFileOperation{Kind: protocol.WorkspaceCreateFile, Path: "compatibility.md", Content: fileBody}
	require.False(t, isSharedWorkspaceRelayCommand(f.operation("create-with-content", withContent)))
	f.relay.replica = nil
	f.apply("create-with-content", withContent)
}

func TestProjectWorkspaceFileReplicaSettlesWithoutRequestWaiter(t *testing.T) {
	verifyProjectWorkspaceFileReplicaSettlement(t, false)
}

func TestProjectWorkspaceFileLateResultAfterWaitDeadline(t *testing.T) {
	verifyProjectWorkspaceFileReplicaSettlement(t, true)
}

func TestProjectWorkspaceFileUnclaimedTimeoutReleasesDirectory(t *testing.T) {
	f := newProjectWorkspaceFileHTTPFixture(t, true)
	origin := f.relay.handler
	survivor := workspaceHandoffTestHandler()
	f.relay.replica = survivor
	enableWorkspaceRelayAcrossRedis(t, origin, survivor)
	ctx := f.relay.ctx
	mutation := admitAndMarkFixtureFileMutation(t, f, "expired-create", "expired.md")
	command := mutation.command
	waiting, cancel := context.WithCancel(ctx)
	defer cancel()
	done := make(chan error, 1)
	go func() {
		_, err := origin.executeAdmittedWorkspaceFileMutation(waiting, mutation)
		done <- err
	}()
	key := workspaceSignalKeys(testWorkspaceID, command.RuntimeID, workspaceFileRelayIDPrefix+command.FileOperationID)[1]
	requestRedis := origin.localReviewRelay.signals.redis
	require.Eventually(t, func() bool {
		return requestRedis.HGet(ctx, key, "state").Val() == "queued"
	}, 3*time.Second, 10*time.Millisecond)
	require.NoError(t, requestRedis.PExpire(ctx, key, workspaceFileUnclaimedProofTTL-time.Second).Err())
	f.relay.requireNoPendingHandoffProbe(f.relay.source)
	cancel()
	select {
	case err := <-done:
		require.NoError(t, err)
	case <-ctx.Done():
		t.Fatal("withdrawn command did not settle")
	}

	replayed := httptest.NewRecorder()
	projectWorkspaceFileTestRouter(survivor).ServeHTTP(replayed, f.request(command))
	require.Equal(t, http.StatusConflict, replayed.Code)
	require.Contains(t, replayed.Body.String(), "file operation expired before the runtime received it")
	require.Contains(t, replayed.Body.String(), "workspace_file_operation_rejected")
	require.NoFileExists(t, filepath.Join(f.command.Path, "expired.md"))
	f.requireIdle()
	f.apply("next-create", protocol.WorkspaceFileOperation{Kind: protocol.WorkspaceCreateFile, Path: "next.md"})
	require.FileExists(t, filepath.Join(f.command.Path, "next.md"))
}

func verifyProjectWorkspaceFileReplicaSettlement(t *testing.T, waitDeadline bool) {
	t.Helper()
	f := newProjectWorkspaceFileHTTPFixture(t, true)
	origin := f.relay.handler
	survivor := workspaceHandoffTestHandler()
	f.relay.replica = survivor
	enableWorkspaceRelayAcrossRedis(t, origin, survivor)
	ctx := f.relay.ctx

	mutation := admitAndMarkFixtureFileMutation(t, f, "orphaned-request", "recovered.md")
	command := mutation.command
	exchange, err := origin.enqueueLocalReview(ctx, command)
	require.NoError(t, err)
	require.NotNil(t, exchange.signal)
	released := false
	t.Cleanup(func() {
		if !released {
			exchange.signal.release(t.Context(), exchange.command)
		}
	})
	key := workspaceSignalKeys(testWorkspaceID, command.RuntimeID, exchange.command.ID)[1]
	redis := exchange.signal.store.redis
	if waitDeadline {
		_, err := origin.enqueueLocalReview(ctx, command)
		require.ErrorIs(t, err, errLocalReviewRelayBusy)
		token, err := redis.HGet(ctx, key, "token").Result()
		require.NoError(t, err)
		require.Equal(t, exchange.command.ClaimToken, token)
		// Claim near the original queue deadline without sleeping through it.
		require.NoError(t, redis.PExpire(ctx, key, workspaceFileUnclaimedProofTTL+2*time.Second).Err())
	} else {
		require.NoError(t, exchange.signal.sub.Close())
	}

	claimed := f.relay.claim(f.relay.source, "file_operation")
	if waitDeadline {
		remaining, err := redis.PTTL(ctx, key).Result()
		require.NoError(t, err)
		require.Greater(t, remaining, workspaceFileClaimResultTTL-localReviewSignalTTL)
		require.LessOrEqual(t, remaining, workspaceFileClaimResultTTL)
		expired, cancel := context.WithDeadline(ctx, time.Now().Add(-time.Second))
		released = true
		_, err = origin.localReviewRelay.wait(expired, exchange)
		cancel()
		require.ErrorIs(t, err, context.DeadlineExceeded)
	}
	result, err := workspacefiles.Apply(ctx, f.files, workspacefiles.Request{
		CommandID: claimed.CommandID, OperationID: claimed.FileOperationID, ActorID: claimed.ActorID, Operation: *claimed.FileOperation,
	})
	require.NoError(t, err)
	page, err := json.Marshal(result)
	require.NoError(t, err)
	report := func(token string, status int) {
		t.Helper()
		request := newDaemonTokenRequest(http.MethodPost, "/relay/result", protocol.LocalReviewResult{
			ClaimToken: token, Page: page,
		}, testWorkspaceID, f.relay.source.host)
		request = testutil.WithURLParams(request, "runtimeId", claimed.RuntimeID, "commandId", claimed.ID)
		testutil.Call(t, survivor.ReportLocalReviewRelay, request).Want(status)
	}
	readAdmission := func() db.WorkspaceFileOperation {
		t.Helper()
		row, err := survivor.Queries.GetWorkspaceFileOperation(ctx, db.GetWorkspaceFileOperationParams{
			WorkspaceID: mutation.directory.workspaceID, ID: mutation.admission.ID,
		})
		require.NoError(t, err)
		return row
	}
	report(uuid.NewString(), http.StatusGone)
	require.Equal(t, "pending", readAdmission().State)
	report(claimed.ClaimToken, http.StatusOK)
	settled := readAdmission()
	require.Equal(t, "completed", settled.State)
	remaining, err := redis.PTTL(ctx, key).Result()
	require.NoError(t, err)
	require.Positive(t, remaining)
	require.LessOrEqual(t, remaining, localReviewSignalTTL)
	report(claimed.ClaimToken, http.StatusOK)
	require.Equal(t, settled.Result, readAdmission().Result)
	require.Equal(t, settled.CompletedAt, readAdmission().CompletedAt)
	require.FileExists(t, filepath.Join(command.Path, command.FileOperation.Path))

	recorder := httptest.NewRecorder()
	projectWorkspaceFileTestRouter(survivor).ServeHTTP(recorder, f.request(command))
	require.Contains(t, string(projectWorkspaceFileResponse(t, recorder)), `"file_id":`)
	f.requireIdle()
}

func admitAndMarkFixtureFileMutation(t *testing.T, f *projectWorkspaceFileHTTPFixture, id, path string) workspaceFileMutation {
	t.Helper()
	origin, ctx := f.relay.handler, f.relay.ctx
	command := f.operation(id, protocol.WorkspaceFileOperation{Kind: protocol.WorkspaceCreateFile, Path: path})
	command.ActorID, command.WorkspaceID, command.DirectoryRoot = testUserID, testWorkspaceID, command.Path
	binding := DocumentCommentResource{
		Kind: "workspace_file", ProjectResourceID: command.ProjectResourceID, RuntimeID: command.RuntimeID, WorkDir: command.Path,
		OwnerKind: "project_resource", OwnerID: command.ProjectResourceID, ProjectID: f.relay.source.project,
	}
	directory, err := origin.prepareWorkspaceFileDirectory(ctx, command, binding)
	require.NoError(t, err)
	admission, err := origin.admitWorkspaceFileOperation(ctx, directory, command)
	require.NoError(t, err)
	command.FileOperationID = uuidToString(admission.ID)
	mutation := workspaceFileMutation{directory: directory, command: command, admission: admission}
	_, err = origin.markWorkspaceFileDispatch(ctx, mutation)
	require.NoError(t, err)
	return mutation
}

func TestProjectWorkspaceFileHTTPLegacyRemainsReadOnly(t *testing.T) {
	f := newProjectWorkspaceFileHTTPFixture(t, false)
	op := f.operation("old-file", protocol.WorkspaceFileOperation{Kind: protocol.WorkspaceCreateFile, Path: "new.txt"})
	refused := f.call(op)
	require.Equal(t, http.StatusConflict, refused.Code, refused.Body.String())
	require.Contains(t, refused.Body.String(), "workspace_file_operations_upgrade_required")
	f.requireIdle()
	read := f.async(f.command)
	claim := f.relay.claim(f.relay.source, "workspace_files")
	f.reportPage(claim, projectWorkspaceFileListing(t, f.command.Path))
	page := projectWorkspaceFileResponse(t, <-read)
	require.Contains(t, string(page), `"file_operations_supported":false`)
	require.Contains(t, string(page), `"file_operation_identity_supported":false`)

	checkout := op
	checkout.Scope = "checkout"
	require.Equal(t, http.StatusBadRequest, f.call(checkout).Code)
	edit := protocol.LocalReviewCommand{Action: "edit", Scope: "directory", ProjectResourceID: op.ProjectResourceID,
		RuntimeID: op.RuntimeID, Path: op.Path, Target: "main", RelativePath: "notes", CommandID: "edit"}
	require.Equal(t, http.StatusForbidden, f.call(edit).Code)
	badRuntime := op
	badRuntime.RuntimeID = uuid.NewString()
	require.Equal(t, http.StatusNotFound, f.call(badRuntime).Code)
	badRoot := op
	badRoot.Path = t.TempDir()
	require.Equal(t, http.StatusBadRequest, f.call(badRoot).Code)
	unauthenticated := f.request(op)
	unauthenticated.Header.Del("Authorization")
	recorder := httptest.NewRecorder()
	f.relay.http.ServeHTTP(recorder, unauthenticated)
	require.Equal(t, http.StatusUnauthorized, recorder.Code)
	f.requireIdle()
}

func TestProjectWorkspaceFileWritesProbeLegacyRuntime(t *testing.T) {
	f := newProjectWorkspaceFileHTTPFixture(t, true)
	metadata, err := json.Marshal(map[string][]string{"capabilities": {protocol.DaemonCapabilityProjectWorkspaceFileOperationsV1}})
	require.NoError(t, err)
	dbfx.Exec(t, "UPDATE agent_runtime SET metadata = $2::jsonb WHERE id = $1", f.command.RuntimeID, string(metadata))

	operation := f.operation("legacy-create", protocol.WorkspaceFileOperation{Kind: protocol.WorkspaceCreateFile, Path: "legacy.md"})
	response := f.async(operation)
	probe := f.relay.claim(f.relay.source, "workspace_files")
	page, err := json.Marshal(map[string]any{"path": f.command.Path, "file_operation_identity_supported": false})
	require.NoError(t, err)
	f.reportPage(probe, page)
	refused := <-response
	require.Equal(t, http.StatusConflict, refused.Code)
	require.Contains(t, refused.Body.String(), "runtime cannot confirm file operation identities")
	require.JSONEq(t, refused.Body.String(), f.call(operation).Body.String())
	f.requireIdle()

	operation = f.operation("legacy-confirmed", *operation.FileOperation)
	response = f.async(operation)
	probe = f.relay.claim(f.relay.source, "workspace_files")
	f.reportPage(probe, projectWorkspaceFileListing(t, f.command.Path))
	command := f.relay.claim(f.relay.source, "file_operation")
	receipt, err := workspacefiles.Apply(f.relay.ctx, f.files, workspacefiles.Request{
		CommandID: command.CommandID, OperationID: command.FileOperationID, ActorID: command.ActorID, Operation: *command.FileOperation,
	})
	require.NoError(t, err)
	page, err = json.Marshal(receipt)
	require.NoError(t, err)
	f.reportPage(command, page)
	require.Contains(t, string(projectWorkspaceFileResponse(t, <-response)), `"file_id":`)
	require.FileExists(t, filepath.Join(f.command.Path, "legacy.md"))
}

func TestProjectWorkspaceFileDirectWriteRefusalReleasesDirectory(t *testing.T) {
	f := newProjectWorkspaceFileHTTPFixture(t, true)
	operation := f.operation("refused-create", protocol.WorkspaceFileOperation{Kind: protocol.WorkspaceCreateFile, Path: "refused.md"})
	response := f.async(operation)
	command := f.relay.claim(f.relay.source, "file_operation")
	f.relay.report(f.relay.source, command, protocol.LocalReviewResult{
		Error: "file operations require the managed environment service", FileOperationRejected: true,
	})
	refused := <-response
	require.Equal(t, http.StatusConflict, refused.Code)
	require.Contains(t, refused.Body.String(), "workspace_file_operation_rejected")
	require.JSONEq(t, refused.Body.String(), f.call(operation).Body.String())
	require.NoFileExists(t, filepath.Join(f.command.Path, "refused.md"))
	f.apply("next-create", protocol.WorkspaceFileOperation{Kind: protocol.WorkspaceCreateFile, Path: "next.md"})
}

func newProjectWorkspaceFileHTTPFixture(t *testing.T, supported bool) *projectWorkspaceFileHTTPFixture {
	t.Helper()
	h := workspaceHandoffTestHandler()
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	t.Cleanup(cancel)
	capabilities := []string{}
	if supported {
		capabilities = append(capabilities, protocol.DaemonCapabilityProjectWorkspaceFileOperationsV1,
			protocol.DaemonCapabilityProjectWorkspaceFileAdmittedWritesV1)
	}
	side := createWorkspaceHandoffTestSide(t, "ordinary project file operations", capabilities)
	user, err := h.Queries.GetUser(ctx, parseUUID(testUserID))
	require.NoError(t, err)
	token, err := h.issueJWT(user, auth.SessionClientLoginToken)
	require.NoError(t, err)
	runtime, err := h.Queries.GetAgentRuntime(ctx, parseUUID(side.runtime))
	require.NoError(t, err)
	directory := newWorkspaceFileDirectory(runtime, DocumentCommentResource{Kind: "workspace_file", ProjectResourceID: side.resource, RuntimeID: side.runtime,
		WorkDir: side.path, OwnerKind: "project_resource", OwnerID: side.resource, ProjectID: side.project})
	dbfx.Cleanup(t, "DELETE FROM workspace_file_host_state WHERE workspace_id=$1 AND host_key=$2", testWorkspaceID, directory.hostKey)
	dbfx.Cleanup(t, "DELETE FROM workspace_file_operation WHERE workspace_id=$1 AND host_key=$2", testWorkspaceID, directory.hostKey)
	dbfx.Cleanup(t, "DELETE FROM workspace_file_resource WHERE workspace_id=$1 AND directory_key=$2", testWorkspaceID, directory.key)
	working, err := os.OpenRoot(side.path)
	require.NoError(t, err)
	t.Cleanup(func() { working.Close() })
	storage, err := os.OpenRoot(t.TempDir())
	require.NoError(t, err)
	t.Cleanup(func() { storage.Close() })
	return &projectWorkspaceFileHTTPFixture{
		relay:   workspaceHandoffHTTPFixture{t: t, handler: h, http: projectWorkspaceFileTestRouter(h), ctx: ctx, token: token, source: side},
		command: protocol.LocalReviewCommand{Action: "workspace_files", Scope: "directory", RuntimeID: side.runtime, ProjectResourceID: side.resource, Path: side.path},
		files:   workspacefiles.Scope{Working: working, Storage: storage},
	}
}

func projectWorkspaceFileTestRouter(h *Handler) http.Handler {
	r := chi.NewRouter()
	r.Use(middleware.Auth(h.Queries, nil, nil))
	r.Use(middleware.RequireWorkspaceMember(h.Queries))
	r.With(RequireHumanActor).Post(projectWorkspaceFileTestPath, h.ForwardLocalReview)
	return r
}

func projectWorkspaceFileRef(t *testing.T, side workspaceHandoffTestSide) string {
	t.Helper()
	ref, err := json.Marshal(map[string]string{"local_path": side.path, "daemon_id": side.host})
	require.NoError(t, err)
	return string(ref)
}
