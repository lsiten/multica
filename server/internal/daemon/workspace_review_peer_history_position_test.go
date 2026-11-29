package daemon

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/daemon/localreview"
	"github.com/multica-ai/multica/server/internal/workspacereviewpeer"
	"github.com/stretchr/testify/require"
)

func TestWorkspaceReviewPeerContinuesTheAuthenticatedGitHistory(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	d := reviewPeerTestDaemon(t, ctx)
	repo := createWorktreeTestRepo(t)
	base := worktreeTestGit(t, repo, "rev-parse", "HEAD")
	worktreeTestGit(t, repo, "commit", "--allow-empty", "-m", "First page")
	anchor := worktreeTestGit(t, repo, "rev-parse", "HEAD")

	relay := reviewPeerProjectCommand(repo)
	relay.Action, relay.Limit = "git_history", 1
	initial := reviewPeerRelay(t, ctx, d, relay)
	require.Empty(t, initial.Error)
	var first localreview.CheckoutHistoryPage
	require.NoError(t, json.Unmarshal(initial.Page, &first))
	require.Equal(t, anchor, first.Head)
	require.True(t, first.HasMore)

	worktreeTestGit(t, repo, "commit", "--allow-empty", "-m", "New HEAD")
	client, answer := openReviewPeer(t, ctx, d, reviewPeerProjectCommand(repo))
	require.True(t, answer.HistoryPositions)
	request := workspacereviewpeer.Request{
		Operation: workspacereviewpeer.GitHistory, Limit: 1, Ref: first.Head, HistoryOffset: uint32(first.NextOffset),
	}
	var next workspaceReviewHistoryPage
	reviewPeerRead(t, ctx, client, request, &next)
	require.Equal(t, anchor, next.Head)
	require.Equal(t, first.NextOffset+1, next.NextOffset)
	require.Equal(t, []localreview.VersionCommit{{SHA: base, Subject: "base"}}, next.Commits)
	require.False(t, next.HasMore)

	worktreeTestGit(t, repo, "checkout", "--detach", base)
	body, err := client.Call(ctx, request)
	require.NoError(t, err)
	require.JSONEq(t, `{"git_history_changed":true}`, string(body))
}
