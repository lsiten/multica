//go:build linux || darwin

package daemon

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/google/uuid"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/stretchr/testify/require"
)

func TestProjectWorkspaceFileOperationsUseManagedChildAndPrivateJournal(t *testing.T) {
	d, unexpected := workspaceLocalHandoffChild(t)
	root := t.TempDir()
	command := protocol.LocalReviewCommand{
		ID: "project-file-list", RuntimeID: "rt-leader", WorkspaceID: "ws-leader",
		ProjectResourceID: "project-files", ActorID: "actor", Path: root, DirectoryRoot: root,
		Action: "workspace_files", Scope: "directory", Limit: 30,
	}
	paged := false
	command.Recursive = &paged
	list := func() workspaceDirectoryPage {
		t.Helper()
		result := d.runRemoteReview(t.Context(), command)
		require.Empty(t, result.Error)
		var page workspaceDirectoryPage
		require.NoError(t, json.Unmarshal(result.Page, &page))
		return page
	}
	page := list()
	require.True(t, page.FileOperationsSupported)
	require.True(t, page.FileOperationIdentitySupported)
	require.False(t, page.FileEditIdentitySupported)

	apply := func(id string, operation protocol.WorkspaceFileOperation) protocol.WorkspaceFileOperationResult {
		t.Helper()
		request := command
		request.Action, request.ID, request.CommandID = "file_operation", "relay-"+id, id
		request.FileOperation, request.FileOperationID = &operation, uuid.NewString()
		result := d.runRemoteReview(t.Context(), request)
		require.Empty(t, result.Error, "operation %s", id)
		receipt, err := protocol.ParseWorkspaceFileReceipt(request, result)
		require.NoError(t, err)
		return receipt
	}
	apply("folder", protocol.WorkspaceFileOperation{Kind: protocol.WorkspaceCreateDirectory, Path: "notes"})
	apply("create", protocol.WorkspaceFileOperation{Kind: protocol.WorkspaceCreateFile, Path: "notes/one.md", Content: "saved body"})
	fileID := uuid.NewString()
	apply("rename", protocol.WorkspaceFileOperation{Kind: protocol.WorkspaceMove, Path: "notes/one.md", Destination: "notes/two.md", ExpectedFileID: fileID})
	require.NoFileExists(t, filepath.Join(root, "notes/one.md"))
	deleted := apply("trash", protocol.WorkspaceFileOperation{Kind: protocol.WorkspaceTrash, Path: "notes/two.md", ExpectedFileID: fileID})
	require.NoFileExists(t, filepath.Join(root, "notes/two.md"))

	trashCommand := command
	trashCommand.Action = "workspace_trash"
	trash := d.runRemoteReview(t.Context(), trashCommand)
	require.Empty(t, trash.Error)
	var listing protocol.WorkspaceTrashPage
	require.NoError(t, json.Unmarshal(trash.Page, &listing))
	require.Len(t, listing.Entries, 1)
	require.Equal(t, deleted.RecoveryID, listing.Entries[0].RecoveryID)
	apply("occupant", protocol.WorkspaceFileOperation{Kind: protocol.WorkspaceCreateFile, Path: "notes/two.md", Content: "existing body"})
	conflict := command
	conflict.Action, conflict.ID, conflict.CommandID = "file_operation", "relay-restore-conflict", "restore-conflict"
	conflict.FileOperationID = uuid.NewString()
	conflict.FileOperation = &protocol.WorkspaceFileOperation{Kind: protocol.WorkspaceRestore, Path: "notes/two.md", RecoveryID: deleted.RecoveryID}
	refused := d.runRemoteReview(t.Context(), conflict)
	require.True(t, refused.FileOperationRejected)
	require.True(t, refused.FileOperationDestinationExists)
	require.False(t, refused.EffectsUnknown)
	occupant, err := os.ReadFile(filepath.Join(root, "notes/two.md"))
	require.NoError(t, err)
	require.Equal(t, "existing body", string(occupant))
	apply("restore", protocol.WorkspaceFileOperation{Kind: protocol.WorkspaceRestore, Path: "notes/restored.md", RecoveryID: deleted.RecoveryID})
	contents, err := os.ReadFile(filepath.Join(root, "notes/restored.md"))
	require.NoError(t, err)
	require.Equal(t, "saved body", string(contents))
	dirEntries, err := os.ReadDir(root)
	require.NoError(t, err)
	require.Len(t, dirEntries, 1)
	require.Equal(t, "notes", dirEntries[0].Name())
	canonical, err := filepath.EvalSymlinks(root)
	require.NoError(t, err)
	journal := filepath.Join(d.cfg.WorkspacesRoot, workspaceFileStorageNamespace(command.WorkspaceID, canonical))
	require.DirExists(t, filepath.Join(journal, "file-operations"))
	probe := command
	probe.Action = "file_operation"
	wire, err := json.Marshal(probe)
	require.NoError(t, err)
	mutationScope, err := d.environmentProcess.readMutationScope(t.Context(), "review.run", wire)
	require.NoError(t, err)
	require.False(t, mutationScope.Global)
	require.True(t, slices.Contains(mutationScope.Paths, canonical))
	require.True(t, slices.Contains(mutationScope.Paths, journal))

	rejected := command
	rejected.Action = "file_operation"
	rejected.CommandID = "refused-write"
	rejected.FileOperation = &protocol.WorkspaceFileOperation{Kind: protocol.WorkspaceCreateFile, Path: "refused.md", Content: "should not be written"}
	outside := t.TempDir()
	require.NoError(t, os.Symlink(outside, filepath.Join(root, "escape")))
	for _, test := range []struct {
		name   string
		change func(*protocol.LocalReviewCommand)
	}{
		{"missing admission", func(c *protocol.LocalReviewCommand) { c.FileOperationID = "" }},
		{"outside registered root", func(c *protocol.LocalReviewCommand) { c.Path = outside }},
		{"root overlaps the daemon journal", func(c *protocol.LocalReviewCommand) {
			c.Path, c.DirectoryRoot = d.cfg.WorkspacesRoot, d.cfg.WorkspacesRoot
		}},
		{"checkout", func(c *protocol.LocalReviewCommand) { c.Scope = "checkout" }},
		{"symlink parent", func(c *protocol.LocalReviewCommand) {
			c.FileOperation = &protocol.WorkspaceFileOperation{Kind: protocol.WorkspaceCreateFile, Path: "escape/refused.md"}
		}},
	} {
		t.Run(test.name, func(t *testing.T) {
			request := rejected
			request.CommandID = test.name
			request.FileOperationID = uuid.NewString()
			test.change(&request)
			result := d.runRemoteReview(t.Context(), request)
			require.NotEmpty(t, result.Error)
			require.True(t, result.FileOperationRejected)
			require.False(t, result.FileOperationDestinationExists)
			require.False(t, result.EffectsUnknown)
		})
	}
	require.NoFileExists(t, filepath.Join(outside, "refused.md"))
	require.NoFileExists(t, filepath.Join(root, "refused.md"))
	require.NoFileExists(t, filepath.Join(d.cfg.WorkspacesRoot, "refused.md"))

	t.Run("direct IPC rejects project write", func(t *testing.T) {
		body, err := json.Marshal(rejected)
		require.NoError(t, err)
		request := httptest.NewRequest(http.MethodPost, "/worktrees/review", bytes.NewReader(body))
		request.Header.Set("Authorization", "Bearer "+d.client.Token())
		request.Header.Set("X-Multica-Profile", d.cfg.Profile)
		response := httptest.NewRecorder()
		d.worktreeReviewHandler()(response, request)
		require.Equal(t, http.StatusBadRequest, response.Code)
	})
	d.environmentProcessActive.Store(false)
	rejected.FileOperationID = uuid.NewString()
	noService := d.runRemoteReview(t.Context(), rejected)
	require.NotEmpty(t, noService.Error)
	require.True(t, noService.FileOperationRejected)
	require.False(t, noService.EffectsUnknown)
	_, err = os.Stat(filepath.Join(root, "refused.md"))
	require.True(t, errors.Is(err, os.ErrNotExist))
	page = list()
	require.False(t, page.FileOperationsSupported)
	require.False(t, page.FileEditIdentitySupported)
	require.Zero(t, unexpected.Load())
}
