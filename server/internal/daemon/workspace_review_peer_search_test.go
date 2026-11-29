//go:build linux || darwin

package daemon

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/workspacereviewpeer"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/stretchr/testify/require"
)

func TestWorkspaceReviewPeerSearchReturnsOnlyScopedMatches(t *testing.T) {
	t.Run("direct", func(t *testing.T) {
		testWorkspaceReviewSearchRoute(t, nil, nil)
	})
	t.Run("forced TURN", func(t *testing.T) {
		ice, wire := interruptibleWorkspaceTURN(t)
		testWorkspaceReviewSearchRoute(t, &ice, wire.forwarded.Load)
	})
}

func testWorkspaceReviewSearchRoute(t *testing.T, ice *protocol.MirrorICEConfig, forwarded func() int64) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	d := reviewPeerTestDaemon(t, ctx)
	root, outside := t.TempDir(), t.TempDir()
	prefix := "nonmatching-prefix " + strings.Repeat("x", 16<<10) + "\n"
	workspacePagingWrite(t, root, "large.txt", prefix+"🙂 A+B here\n"+strings.Repeat("unrelated-line\n", 6<<10))
	workspacePagingWrite(t, root, "no-match.txt", strings.Repeat("test-content-should-not-travel\n", 1600))
	workspacePagingWrite(t, outside, "outside.txt", "outside A+B")
	require.NoError(t, os.Symlink(outside, filepath.Join(root, "external")))
	client, signal := openReviewPeerWithICE(t, ctx, d, reviewPeerProjectCommand(root), ice)
	var turnBefore int64
	if forwarded != nil {
		turnBefore = forwarded()
		require.Contains(t, signal.SDP.SDP, "typ relay")
		require.NotContains(t, signal.SDP.SDP, "typ host")
	}
	search := workspacereviewpeer.Request{
		Operation: workspacereviewpeer.FileSearch,
		Search: &workspacereviewpeer.FileSearchRequest{
			Query: "a+b", Paths: []string{"large.txt", "no-match.txt", "external/outside.txt"},
		},
	}
	var result struct{ Files []workspaceSearchFile }
	searchStarted := time.Now()
	raw := reviewPeerRead(t, ctx, client, search, &result)
	searchElapsed := time.Since(searchStarted)
	require.Len(t, result.Files, 3)
	require.Equal(t, []workspaceSearchMatch{{
		Line: 2, Offset: len(prefix) + 3, Snippet: "🙂 A+B here", SnippetOffset: 3, MatchLength: 3, WindowOffset: len(prefix), Column: 4,
	}}, result.Files[0].Matches)
	require.True(t, result.Files[0].Truncated)
	require.Len(t, result.Files[0].Revision, 64)
	require.Equal(t, workspaceSearchFile{Path: "no-match.txt", Matches: []workspaceSearchMatch{}}, result.Files[1])
	require.Equal(t, workspaceSearchFile{Path: "external/outside.txt", Failed: true, Matches: []workspaceSearchMatch{}}, result.Files[2])
	require.Less(t, len(raw), 512)
	require.NotContains(t, raw, "nonmatching-prefix")
	require.NotContains(t, raw, "test-content-should-not-travel")
	require.NotContains(t, raw, "outside A+B")
	var preview workspaceFileContentPage
	previewStarted := time.Now()
	reviewPeerRead(t, ctx, client, workspacereviewpeer.Request{
		Operation: workspacereviewpeer.FilePreview, Path: result.Files[0].Path,
		PreviewOffset: uint32(result.Files[0].Matches[0].WindowOffset), ContentRevision: result.Files[0].Revision,
	}, &preview)
	previewElapsed := time.Since(previewStarted)
	require.True(t, strings.HasPrefix(preview.Content.Text, "🙂 A+B here\n"))
	require.Equal(t, len(prefix), preview.Content.Offset)
	t.Logf("scanned %d bytes across two candidates, returned %d search payload bytes in %s and one %d-byte source window in %s",
		workspaceSearchScanBytes+len("test-content-should-not-travel\n")*1600, len(raw), searchElapsed,
		preview.Content.NextOffset-preview.Content.Offset, previewElapsed)
	if forwarded != nil {
		turnBytes := forwarded() - turnBefore
		require.Greater(t, turnBytes, int64(preview.Content.NextOffset-preview.Content.Offset))
		t.Logf("TURN forwarded %d UDP bytes across lookup and preview", turnBytes)
	}
	workspacePagingWrite(t, root, "large.txt", prefix+"🙂 replacement\n")
	obsolete, err := client.Call(ctx, workspacereviewpeer.Request{
		Operation: workspacereviewpeer.FilePreview, Path: result.Files[0].Path,
		PreviewOffset: uint32(result.Files[0].Matches[0].WindowOffset), ContentRevision: result.Files[0].Revision,
	})
	require.NoError(t, err)
	require.JSONEq(t, `{"file_changed":true}`, string(obsolete))
}
