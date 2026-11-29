//go:build linux || darwin

package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/stretchr/testify/require"
)

func TestLocalWorkspaceBrowseUsesOwnedTaskAndPinnedFileRevision(t *testing.T) {
	d := reviewPeerTestDaemon(t, t.Context())
	task := createTaskDir(t, d.cfg.WorkspacesRoot, "ws1", "task1", nil)
	root := filepath.Join(task, "workdir")
	require.NoError(t, os.MkdirAll(filepath.Join(root, "docs"), 0o700))
	workspacePagingWrite(t, root, "docs/selected.txt", "original body")
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	read := func(input worktreeReviewRequest) *httptest.ResponseRecorder {
		raw, err := json.Marshal(input)
		require.NoError(t, err)
		request := httptest.NewRequestWithContext(ctx, http.MethodPost, "/worktrees/review", bytes.NewReader(raw))
		request.Header.Set("Authorization", "Bearer "+d.client.Token())
		request.Header.Set("X-Multica-Profile", d.cfg.Profile)
		response := httptest.NewRecorder()
		d.worktreeReviewHandler()(response, request)
		return response
	}
	input := worktreeReviewRequest{
		WorkspaceID: "ws1", RuntimeID: "runtime", TaskID: "task1", Scope: "run", Path: root,
		Action: "workspace_files", RelativePath: "docs", Recursive: new(false), Limit: 100,
	}
	func() {
		require.True(t, localReviewOperations.TryLock())
		defer localReviewOperations.Unlock()
		page := read(input)
		require.Equal(t, http.StatusOK, page.Code, page.Body.String())
		require.NotContains(t, page.Body.String(), "original body")
		var listing workspaceDirectoryPage
		require.NoError(t, json.Unmarshal(page.Body.Bytes(), &listing))
		require.Equal(t, []workspaceDirectoryEntry{{
			Path: "docs/selected.txt", Size: 13, ModifiedAtMS: workspacePagingModifiedAt(t, root, "docs/selected.txt"),
		}}, listing.Entries)
		require.NotEmpty(t, listing.ListingRevision)
	}()

	item := d.runRemoteReview(ctx, protocol.LocalReviewCommand{
		Action: protocol.WorkspaceItemAction, ActorID: "member", WorkspaceID: input.WorkspaceID,
		RuntimeID: input.RuntimeID, TaskID: input.TaskID, Scope: input.Scope, Path: root,
		RelativePath: "docs/selected.txt",
	})
	require.Empty(t, item.Error)
	require.NotNil(t, item.WorkspaceItem)
	input.Action, input.RelativePath, input.SnapshotID, input.Limit = "file_content", "docs/selected.txt", item.WorkspaceItem.ContentRevision, 4096
	require.True(t, localReviewOperations.TryLock())
	defer localReviewOperations.Unlock()
	page := read(input)
	require.Equal(t, http.StatusOK, page.Code, page.Body.String())
	var preview workspaceFileContentPage
	require.NoError(t, json.Unmarshal(page.Body.Bytes(), &preview))
	require.Equal(t, input.SnapshotID, preview.Revision)
	require.Equal(t, "original body", preview.Content.Text)

	require.NoError(t, os.Rename(filepath.Join(root, "docs/selected.txt"), filepath.Join(root, "docs/old.txt")))
	workspacePagingWrite(t, root, "docs/selected.txt", "replacement")
	rejected := read(input)
	require.Equal(t, http.StatusConflict, rejected.Code, rejected.Body.String())
	require.NotContains(t, rejected.Body.String(), "replacement")
}

func TestRelayedWorkspaceFileReadsCompleteWhileGitGateIsHeld(t *testing.T) {
	d := reviewPeerTestDaemon(t, t.Context())
	task := createTaskDir(t, d.cfg.WorkspacesRoot, "ws1", "task1", nil)
	root := filepath.Join(task, "workdir")
	require.NoError(t, os.MkdirAll(root, 0o700))
	workspacePagingWrite(t, root, "selected.txt", "preview body")

	require.True(t, localReviewOperations.TryLock())
	defer localReviewOperations.Unlock()
	for _, scope := range []struct{ kind, task, project string }{
		{kind: "run", task: "task1"},
		{kind: "directory", project: "project1"},
	} {
		t.Run(scope.kind, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), time.Second)
			defer cancel()
			request := protocol.LocalReviewCommand{
				WorkspaceID: "ws1", RuntimeID: "runtime", ActorID: "member", TaskID: scope.task,
				ProjectResourceID: scope.project, Path: root, Scope: scope.kind,
				Action: "workspace_files", Recursive: new(false), Limit: 40,
			}
			if scope.project != "" {
				request.DirectoryRoot = root
			}
			result := d.runRemoteReview(ctx, request)
			require.Empty(t, result.Error)
			var listing workspaceDirectoryPage
			require.NoError(t, json.Unmarshal(result.Page, &listing))
			require.Equal(t, []workspaceDirectoryEntry{{
				Path: "selected.txt", Size: 12, ModifiedAtMS: workspacePagingModifiedAt(t, root, "selected.txt"),
			}}, listing.Entries)
			require.NotContains(t, string(result.Page), "preview body")

			request.RelativePath, request.Action = "selected.txt", protocol.WorkspaceItemAction
			item := d.runRemoteReview(ctx, request)
			require.Empty(t, item.Error)
			require.NotNil(t, item.WorkspaceItem)
			request.Action, request.SnapshotID, request.Limit = "file_content", item.WorkspaceItem.ContentRevision, 4096
			result = d.runRemoteReview(ctx, request)
			require.Empty(t, result.Error)
			var preview workspaceFileContentPage
			require.NoError(t, json.Unmarshal(result.Page, &preview))
			require.Equal(t, request.SnapshotID, preview.Revision)
			require.Equal(t, "preview body", preview.Content.Text)
		})
	}
}

func TestWorkspaceItemManagedRuntimeStatsOnlyTheSelectedEntry(t *testing.T) {
	d, unexpected := workspaceLocalHandoffChild(t)
	project := t.TempDir()
	outside := t.TempDir()
	require.NoError(t, os.WriteFile(filepath.Join(project, "file.txt"), []byte("private file contents"), 0o600))
	require.NoError(t, os.WriteFile(filepath.Join(outside, "outside.txt"), []byte("outside"), 0o600))
	require.NoError(t, os.MkdirAll(filepath.Join(project, "nested/.multica/workspace-handoff/staged"), 0o700))
	require.NoError(t, os.Symlink(outside, filepath.Join(project, "link")))
	require.NoError(t, os.Symlink("file.txt", filepath.Join(project, "leaf-link")))
	require.NoError(t, os.Symlink("nested/.multica/workspace-handoff", filepath.Join(project, "stage-link")))
	command := protocol.LocalReviewCommand{
		ID: "selected-item", ClaimToken: "claim", Action: protocol.WorkspaceItemAction, ActorID: "actor",
		WorkspaceID: "ws-leader", RuntimeID: "rt-leader", ProjectResourceID: "project",
		Scope: "directory", Path: project, DirectoryRoot: project,
	}
	for _, test := range []struct {
		path      string
		directory bool
		size      *int64
	}{
		{path: "file.txt", size: new(int64(21))},
		{path: "nested", directory: true},
	} {
		t.Run(test.path, func(t *testing.T) {
			selected := command
			selected.RelativePath = test.path
			result := d.runRemoteReview(t.Context(), selected)
			require.Empty(t, result.Error)
			require.Equal(t, "claim", result.ClaimToken)
			require.NotNil(t, result.WorkspaceItem)
			item := *result.WorkspaceItem
			if test.directory {
				require.Empty(t, item.ContentRevision)
			} else {
				require.True(t, protocol.ValidWorkspaceContentRevision(item.ContentRevision))
			}
			item.ContentRevision = ""
			require.Equal(t, protocol.WorkspaceItemMetadata{Path: test.path, Directory: &test.directory, Size: test.size}, item)
			require.Empty(t, result.Page)
			require.Empty(t, result.Edit)
			wire, err := json.Marshal(result)
			require.NoError(t, err)
			require.NotContains(t, string(wire), "private file contents")
			require.NotContains(t, string(wire), project)
		})
	}
	for _, selected := range []string{"../outside.txt", "nested//entry", "link/outside.txt", "leaf-link", "stage-link/staged", "nested/.multica/workspace-handoff/staged", "missing"} {
		t.Run(selected, func(t *testing.T) {
			request := command
			request.RelativePath = selected
			result := d.runRemoteReview(t.Context(), request)
			require.NotEmpty(t, result.Error)
			require.Nil(t, result.WorkspaceItem)
		})
	}
	task := createTaskDir(t, d.cfg.WorkspacesRoot, "ws-leader", "itemtask", nil)
	workdir := filepath.Join(task, "workdir")
	require.NoError(t, os.Mkdir(workdir, 0o700))
	require.NoError(t, os.WriteFile(filepath.Join(workdir, "task.txt"), []byte("task"), 0o600))
	taskCommand := command
	taskCommand.ProjectResourceID, taskCommand.TaskID, taskCommand.DirectoryRoot = "", "itemtask", ""
	taskCommand.Scope, taskCommand.Path, taskCommand.RelativePath = "run", workdir, "task.txt"
	result := d.runRemoteReview(t.Context(), taskCommand)
	require.Empty(t, result.Error)
	require.NotNil(t, result.WorkspaceItem)
	taskItem := *result.WorkspaceItem
	require.True(t, protocol.ValidWorkspaceContentRevision(taskItem.ContentRevision))
	taskItem.ContentRevision = ""
	require.Equal(t, protocol.WorkspaceItemMetadata{Path: "task.txt", Directory: new(false), Size: new(int64(4))}, taskItem)

	body, err := json.Marshal(taskCommand)
	require.NoError(t, err)
	request := httptest.NewRequest(http.MethodPost, "/worktrees/review", bytes.NewReader(body))
	request.Header.Set("Authorization", "Bearer "+d.client.Token())
	request.Header.Set("X-Multica-Profile", d.cfg.Profile)
	response := httptest.NewRecorder()
	d.worktreeReviewHandler()(response, request)
	require.Equal(t, http.StatusBadRequest, response.Code)
	require.NotContains(t, response.Body.String(), "task.txt")
	require.Zero(t, unexpected.Load())
	t.Log("one bounded stat returned metadata for an owned project and task with no body or backend request")
}
