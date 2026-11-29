package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

func TestLocalReviewGitMetadataWhileSnapshotGateIsBusy(t *testing.T) {
	d := reviewPeerTestDaemon(t, t.Context())
	taskRoot := createTaskDir(t, d.cfg.WorkspacesRoot, "ws1", "task1", nil)
	source := createWorktreeTestRepo(t)
	repo := filepath.Join(taskRoot, "workdir", "repo")
	worktreeTestGit(t, source, "worktree", "add", "-b", "metadata-topic", repo)
	head := worktreeTestGit(t, repo, "rev-parse", "HEAD")

	require.True(t, localReviewOperations.TryLock())
	defer localReviewOperations.Unlock()

	for _, action := range []string{"git_history", "branches", "repositories"} {
		t.Run("project-relay/"+action, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), time.Second)
			defer cancel()
			command := reviewPeerProjectCommand(repo)
			command.Action, command.Limit = action, 1
			result := reviewPeerRelay(t, ctx, d, command)
			require.Empty(t, result.Error)
			if action == "branches" {
				require.Contains(t, result.Branches, "refs/heads/metadata-topic")
			} else {
				requireGitMetadata(t, action, result.Page, head, repo)
			}
		})
		t.Run("desktop-loopback/"+action, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), time.Second)
			defer cancel()
			body, err := json.Marshal(worktreeReviewRequest{
				WorkspaceID: "ws1", RuntimeID: "runtime", TaskID: "task1",
				Scope: "checkout", Action: action, Path: repo, Limit: 1,
			})
			require.NoError(t, err)
			request := httptest.NewRequestWithContext(ctx, http.MethodPost, "/worktrees/review", bytes.NewReader(body))
			request.Header.Set("Authorization", "Bearer test-token")
			request.Header.Set("X-Multica-Profile", d.cfg.Profile)
			response := httptest.NewRecorder()
			d.worktreeReviewHandler()(response, request)
			require.Equal(t, http.StatusOK, response.Code, response.Body.String())
			requireGitMetadata(t, action, response.Body.Bytes(), head, repo)
		})
	}
	require.NoDirExists(t, filepath.Join(d.cfg.WorkspacesRoot, ".checkout-reviews"))
}

func requireGitMetadata(t *testing.T, action string, body []byte, head, repo string) {
	t.Helper()
	switch action {
	case "git_history":
		var history workspaceReviewHistoryPage
		require.NoError(t, json.Unmarshal(body, &history))
		require.Equal(t, head, history.Head)
		require.Len(t, history.Commits, 1)
		require.Equal(t, head, history.Commits[0].SHA)
	case "branches":
		var result struct {
			Branches []string `json:"branches"`
		}
		require.NoError(t, json.Unmarshal(body, &result))
		require.Contains(t, result.Branches, "refs/heads/metadata-topic")
	case "repositories":
		var result struct {
			Repositories []string `json:"repositories"`
		}
		require.NoError(t, json.Unmarshal(body, &result))
		require.Equal(t, []string{repo}, result.Repositories)
	}
}
