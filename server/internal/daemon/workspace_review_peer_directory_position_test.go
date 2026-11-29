package daemon

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/workspacereviewpeer"
	"github.com/stretchr/testify/require"
)

func TestWorkspaceReviewPeerContinuesTheAuthenticatedDirectoryPage(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	d := reviewPeerTestDaemon(t, ctx)
	repo := createWorktreeTestRepo(t)
	require.NoError(t, os.Mkdir(filepath.Join(repo, "docs"), 0700))
	workspacePagingWrite(t, repo, "docs/a.txt", "first")
	workspacePagingWrite(t, repo, "docs/b.txt", "second")

	recursive := false
	relay := reviewPeerProjectCommand(repo)
	relay.Action, relay.Scope, relay.RelativePath, relay.Recursive, relay.Limit = "workspace_files", "directory", "docs", &recursive, 1
	readRelay := func() workspaceDirectoryPage {
		result := reviewPeerRelay(t, ctx, d, relay)
		require.Empty(t, result.Error)
		var page workspaceDirectoryPage
		require.NoError(t, json.Unmarshal(result.Page, &page))
		return page
	}
	first := readRelay()
	require.True(t, first.HasMore)

	client, answer := openReviewPeer(t, ctx, d, reviewPeerProjectCommand(repo))
	require.True(t, answer.DirectoryPositions)
	request := workspacereviewpeer.Request{
		Operation: workspacereviewpeer.ListDirectories, Path: "docs", Limit: 1,
		DirectoryOffset: uint32(first.NextOffset), ListingRevision: first.ListingRevision,
	}
	var next workspaceReviewDirectoryPage
	raw := reviewPeerRead(t, ctx, client, request, &next)
	require.Equal(t, first.ListingRevision, next.ListingRevision)
	require.Len(t, next.Entries, 1)
	require.Equal(t, "docs/b.txt", next.Entries[0].Path)
	require.NotContains(t, raw, "second")

	require.NoError(t, os.Rename(filepath.Join(repo, "docs/b.txt"), filepath.Join(repo, "docs/c.txt")))
	stale, err := client.Call(ctx, request)
	require.NoError(t, err)
	require.JSONEq(t, `{"directory_changed":true}`, string(stale))

	if runtime.GOOS != "windows" {
		require.NoError(t, os.Rename(filepath.Join(repo, "docs/c.txt"), filepath.Join(repo, "docs/c:legacy.txt")))
		first = readRelay()
		request.ListingRevision = first.ListingRevision
		body, err := client.Call(ctx, request)
		require.ErrorIs(t, err, workspacereviewpeer.ErrFailed)
		require.Empty(t, body)

		relay.Offset, relay.SnapshotID = first.NextOffset, first.ListingRevision
		next := readRelay()
		require.Len(t, next.Entries, 1)
		require.Equal(t, "docs/c:legacy.txt", next.Entries[0].Path)
	}
}
