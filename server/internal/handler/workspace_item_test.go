//go:build linux || darwin

package handler

import (
	"encoding/json"
	"github.com/multica-ai/multica/server/internal/auth"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/multica-ai/multica/server/internal/testutil"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/stretchr/testify/require"
)

const workspaceItemTestPath = "/api/local-reviews/workspace-item"

type workspaceItemHTTPFixture struct {
	project *projectWorkspaceFileHTTPFixture
	input   workspaceItemRequest
}

func TestWorkspaceItemHTTPKeepsIdentityAndDeclinesAmbiguousPaths(t *testing.T) {
	f := newWorkspaceItemHTTPFixture(t, true)
	base := f.project
	require.NoError(t, base.files.Working.WriteFile("file.txt", []byte("private sample bytes"), 0o600))
	first := f.observe(f.input)
	require.False(t, first.Directory)
	require.True(t, protocol.ValidWorkspaceContentRevision(first.ContentRevision))
	require.EqualValues(t, 20, *first.Size)
	require.NotEmpty(t, first.FileID)
	require.Equal(t, first, f.observe(f.input))
	post := f.async(f.input)
	command := base.relay.claim(base.relay.source, protocol.WorkspaceItemAction)
	base.relay.report(base.relay.source, command, protocol.LocalReviewResult{
		WorkspaceItem: &protocol.WorkspaceItemMetadata{Path: "file.txt", Directory: new(false), Size: new(int64(20))},
	})
	legacy := <-post
	require.Equal(t, http.StatusOK, legacy.Code, legacy.Body.String())
	require.NotContains(t, legacy.Body.String(), "content_revision")
	require.Contains(t, legacy.Body.String(), first.FileID)

	pageRequest := base.async(base.command)
	pageCommand := base.relay.claim(base.relay.source, "workspace_files")
	base.reportPage(pageCommand, projectWorkspaceFileListing(t, base.command.Path, "file.txt"))
	var listing struct {
		DirectoryID string `json:"directory_id"`
		Entries     []struct {
			FileID string `json:"file_id"`
		} `json:"entries"`
	}
	require.NoError(t, json.Unmarshal(projectWorkspaceFileResponse(t, <-pageRequest), &listing))
	require.Len(t, listing.Entries, 1)
	require.Equal(t, first.FileID, listing.Entries[0].FileID)
	require.Equal(t, first.DirectoryID, listing.DirectoryID)

	base.apply("workspace-item-rename", protocol.WorkspaceFileOperation{
		Kind: protocol.WorkspaceMove, Path: "file.txt", Destination: "renamed.txt", ExpectedFileID: first.FileID,
	})
	require.Equal(t, http.StatusConflict, f.finishStat(f.input, base.relay.source).Code)
	renamed := f.input
	renamed.RelativePath = "renamed.txt"
	second := f.observe(renamed)
	require.Equal(t, first.FileID, second.FileID)
	require.Equal(t, first.DirectoryID, second.DirectoryID)
	require.Greater(t, second.DirectoryRevision, first.DirectoryRevision)

	deleted := base.apply("workspace-item-trash", protocol.WorkspaceFileOperation{
		Kind: protocol.WorkspaceTrash, Path: "renamed.txt", ExpectedFileID: first.FileID,
	})
	base.apply("workspace-item-restore", protocol.WorkspaceFileOperation{
		Kind: protocol.WorkspaceRestore, Path: "restored.txt", RecoveryID: deleted.RecoveryID,
	})
	restored := f.input
	restored.RelativePath = "restored.txt"
	require.Equal(t, first.FileID, f.observe(restored).FileID)

	alias := base.relay.source
	alias.resource = dbfx.Insert(t, "project_resource", testutil.Cols{
		"workspace_id": testWorkspaceID, "project_id": dbfx.Project(t, "workspace item alias"), "resource_type": "local_directory",
		"resource_ref": projectWorkspaceFileRef(t, alias), "created_by": testUserID,
	})
	other := restored
	other.ProjectResourceID = alias.resource
	ambiguous := f.finishStat(other, alias)
	require.Equal(t, http.StatusConflict, ambiguous.Code)
	require.Contains(t, ambiguous.Body.String(), "workspace_item_unavailable")

	require.NoError(t, base.files.Working.Remove("restored.txt"))
	require.NoError(t, base.files.Working.Mkdir("restored.txt", 0o700))
	changedKind := f.finishStat(restored, base.relay.source)
	require.Equal(t, http.StatusConflict, changedKind.Code)
	require.Contains(t, changedKind.Body.String(), "workspace_item_unavailable")

	require.NoError(t, base.files.Working.Mkdir("new-folder", 0o700))
	dir := f.input
	dir.RelativePath = "new-folder"
	folder := f.observe(dir)
	require.True(t, folder.Directory)
	require.Nil(t, folder.Size)
	require.Empty(t, folder.ContentRevision)
	require.NotEmpty(t, folder.FileID)
	t.Log("selected item matched authoritative listing identity, preserved renamed and restored IDs, and declined moved, aliased and changed-kind paths")
}

func TestWorkspaceItemHTTPRejectsForgedReceiptsAndStaleHostRevision(t *testing.T) {
	f := newWorkspaceItemHTTPFixture(t, true)
	base := f.project
	require.NoError(t, base.files.Working.WriteFile("file.txt", []byte("existing"), 0o600))
	type replyCase struct {
		name   string
		result protocol.LocalReviewResult
	}
	for _, test := range []replyCase{
		{"wrong path", protocol.LocalReviewResult{WorkspaceItem: &protocol.WorkspaceItemMetadata{Path: "other", Directory: new(false)}}},
		{"missing entry type", protocol.LocalReviewResult{WorkspaceItem: &protocol.WorkspaceItemMetadata{Path: "file.txt"}}},
		{"invalid revision", protocol.LocalReviewResult{WorkspaceItem: &protocol.WorkspaceItemMetadata{Path: "file.txt", Directory: new(false), ContentRevision: "invalid"}}},
		{"unexpected file body", protocol.LocalReviewResult{WorkspaceItem: &protocol.WorkspaceItemMetadata{Path: "file.txt", Directory: new(false)}, Page: json.RawMessage(`{"text":"private"}`)}},
	} {
		t.Run(test.name, func(t *testing.T) {
			post := f.async(f.input)
			command := base.relay.claim(base.relay.source, protocol.WorkspaceItemAction)
			base.relay.report(base.relay.source, command, test.result)
			response := <-post
			require.Equal(t, http.StatusBadGateway, response.Code)
			require.NotContains(t, response.Body.String(), "private")
		})
	}
	post := f.async(f.input)
	command := base.relay.claim(base.relay.source, protocol.WorkspaceItemAction)
	base.apply("advance-item-host-revision", protocol.WorkspaceFileOperation{Kind: protocol.WorkspaceCreateFile, Path: "other.txt"})
	base.relay.report(base.relay.source, command, protocol.LocalReviewResult{
		WorkspaceItem: &protocol.WorkspaceItemMetadata{Path: "file.txt", Directory: new(false), Size: new(int64(8))},
	})
	response := <-post
	require.Equal(t, http.StatusConflict, response.Code)
	require.Contains(t, response.Body.String(), "workspace_file_directory_changed")

	post = f.async(f.input)
	command = base.relay.claim(base.relay.source, protocol.WorkspaceItemAction)
	rebound := base.relay.source
	rebound.path = t.TempDir()
	dbfx.Exec(t, "UPDATE project_resource SET resource_ref=$1 WHERE id=$2", projectWorkspaceFileRef(t, rebound), rebound.resource)
	base.relay.report(base.relay.source, command, protocol.LocalReviewResult{
		WorkspaceItem: &protocol.WorkspaceItemMetadata{Path: "file.txt", Directory: new(false), Size: new(int64(8))},
	})
	response = <-post
	require.Equal(t, http.StatusConflict, response.Code)
	require.Contains(t, response.Body.String(), "workspace_item_unavailable")
}

func TestWorkspaceItemHTTPRejectsUnsupportedAndUnboundRequests(t *testing.T) {
	f := newWorkspaceItemHTTPFixture(t, false)
	base := f.project
	response := f.call(f.input)
	require.Equal(t, http.StatusNotImplemented, response.Code, response.Body.String())
	require.Contains(t, response.Body.String(), "workspace_item_unsupported")
	for _, relative := range []string{".", "a/../b", "a//b", ".multica/workspace-handoff/staged/payload"} {
		request := f.input
		request.RelativePath = relative
		require.Equal(t, http.StatusBadRequest, f.call(request).Code)
	}
	wrongRoot := f.input
	wrongRoot.Path = t.TempDir()
	require.Equal(t, http.StatusBadRequest, f.call(wrongRoot).Code)
	wrongRuntime := f.input
	wrongRuntime.RuntimeID = uuid.NewString()
	require.Equal(t, http.StatusNotFound, f.call(wrongRuntime).Code)

	anonymous := f.request(f.input)
	anonymous.Header.Del("Authorization")
	recorder := httptest.NewRecorder()
	base.relay.http.ServeHTTP(recorder, anonymous)
	require.Equal(t, http.StatusUnauthorized, recorder.Code)

	tenant := dbfx.Workspace(t, "workspace item other tenant", "workspace-item-"+uuid.NewString())
	dbfx.Member(t, tenant, testUserID, "owner")
	foreignWorkspace := f.request(f.input)
	foreignWorkspace.Header.Set("X-Workspace-ID", tenant)
	recorder = httptest.NewRecorder()
	base.relay.http.ServeHTTP(recorder, foreignWorkspace)
	require.Equal(t, http.StatusNotFound, recorder.Code)

	other := dbfx.User(t, "workspace item non-owner", "item-"+uuid.NewString()+"@example.test")
	dbfx.Member(t, testWorkspaceID, other, "member")
	user, err := base.relay.handler.Queries.GetUser(base.relay.ctx, parseUUID(other))
	require.NoError(t, err)
	token, err := base.relay.handler.issueJWT(user, auth.SessionClientLoginToken)
	require.NoError(t, err)
	foreignUser := f.request(f.input)
	foreignUser.Header.Set("Authorization", "Bearer "+token)
	recorder = httptest.NewRecorder()
	base.relay.http.ServeHTTP(recorder, foreignUser)
	require.Equal(t, http.StatusNotFound, recorder.Code)

	generic := base.command
	generic.Action, generic.RelativePath = protocol.WorkspaceItemAction, f.input.RelativePath
	require.Equal(t, http.StatusBadRequest, base.call(generic).Code)
	base.requireIdle()
}

func newWorkspaceItemHTTPFixture(t *testing.T, supported bool) *workspaceItemHTTPFixture {
	t.Helper()
	base := newProjectWorkspaceFileHTTPFixture(t, true)
	if supported {
		metadata, err := json.Marshal(map[string][]string{"capabilities": {
			protocol.DaemonCapabilityWorkspaceItemV1, protocol.DaemonCapabilityProjectWorkspaceFileOperationsV1,
			protocol.DaemonCapabilityProjectWorkspaceFileAdmittedWritesV1,
		}})
		require.NoError(t, err)
		dbfx.Exec(t, "UPDATE agent_runtime SET metadata=$1 WHERE id=$2", string(metadata), base.relay.source.runtime)
	}
	base.relay.http.(*chi.Mux).With(RequireHumanActor).Post(workspaceItemTestPath, base.relay.handler.ResolveWorkspaceItem)
	return &workspaceItemHTTPFixture{project: base, input: workspaceItemRequest{
		RuntimeID: base.command.RuntimeID, ProjectResourceID: base.command.ProjectResourceID, RelativePath: "file.txt",
	}}
}
