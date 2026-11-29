//go:build linux || darwin

package daemon

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/workspacereviewpeer"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/stretchr/testify/require"
)

func TestWorkspaceReviewPeerPreviewReadsOnlyExplicitBoundedText(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	d := reviewPeerTestDaemon(t, ctx)
	root, outside := t.TempDir(), t.TempDir()
	prefix := strings.Repeat("<", workspacereviewpeer.MaxPreviewBytes)
	secretSuffix := "fixture-does-not-travel-in-preview"
	workspacePagingWrite(t, root, "large.txt", prefix+secretSuffix)
	workspacePagingWrite(t, root, "small.txt", "read-only\n")
	workspacePagingWrite(t, root, "rune.txt", "A🙂Z")
	workspacePagingWrite(t, root, "binary.txt", "prefix\x00tail")
	workspacePagingWrite(t, root, "control.txt", "prefix\x08tail")
	workspacePagingWrite(t, root, "invalid.txt", "prefix\xfftail")
	workspacePagingWrite(t, root, "invalid-at-eof.txt", "prefix\xf0")
	workspacePagingWrite(t, outside, "outside.txt", "outside")
	require.NoError(t, os.MkdirAll(filepath.Join(root, ".multica/workspace-handoff"), 0o700))
	workspacePagingWrite(t, root, ".multica/workspace-handoff/private.txt", "private")
	require.NoError(t, os.Symlink("small.txt", filepath.Join(root, "leaf-link.txt")))
	require.NoError(t, os.Symlink(outside, filepath.Join(root, "outside-link")))
	require.NoError(t, os.Symlink(".multica/workspace-handoff", filepath.Join(root, "stage-link")))
	client, _ := openReviewPeer(t, ctx, d, reviewPeerProjectCommand(root))

	var listing workspaceReviewDirectoryPage
	rawList := reviewPeerRead(t, ctx, client, workspacereviewpeer.Request{Operation: workspacereviewpeer.ListDirectories}, &listing)
	require.NotEmpty(t, listing.Entries)
	require.NotContains(t, rawList, "read-only")
	require.NotContains(t, rawList, secretSuffix)
	require.NotContains(t, rawList, "content_revision")
	require.NotContains(t, rawList, "file_id")

	var large workspaceFileContentPage
	rawPreview := reviewPeerRead(t, ctx, client, workspacereviewpeer.Request{Operation: workspacereviewpeer.FilePreview, Path: "large.txt"}, &large)
	require.Equal(t, "large.txt", large.Path)
	require.Len(t, large.Revision, 64)
	require.Equal(t, workspaceFileContentRange{
		Text: prefix, Encoding: "utf8", Offset: 0, NextOffset: workspacereviewpeer.MaxPreviewBytes,
		Size: int64(len(prefix + secretSuffix)), HasMore: true,
	}, large.Content)
	require.LessOrEqual(t, len(rawPreview)+64, workspacereviewpeer.MaxResponseBytes)
	require.NotContains(t, rawPreview, secretSuffix)
	require.NotContains(t, rawPreview, "file_id")
	require.NotContains(t, rawPreview, "next_cursor")

	var cut workspaceFileContentPage
	reviewPeerRead(t, ctx, client, workspacereviewpeer.Request{Operation: workspacereviewpeer.FilePreview, Path: "rune.txt", Limit: 3}, &cut)
	require.Equal(t, workspaceFileContentRange{Text: "A", Encoding: "utf8", NextOffset: 1, Size: int64(len("A🙂Z")), HasMore: true}, cut.Content)
	continuation := workspacereviewpeer.Request{Operation: workspacereviewpeer.FilePreview, Path: cut.Path, PreviewOffset: uint32(cut.Content.NextOffset), ContentRevision: cut.Revision}
	var tail workspaceFileContentPage
	reviewPeerRead(t, ctx, client, continuation, &tail)
	require.Equal(t, cut.Revision, tail.Revision)
	require.Equal(t, workspaceFileContentRange{Text: "🙂Z", Encoding: "utf8", Offset: 1, NextOffset: 6, Size: 6}, tail.Content)
	workspacePagingWrite(t, root, "rune.txt", "x")
	replacedRange, err := client.Call(ctx, continuation)
	require.NoError(t, err)
	require.JSONEq(t, `{"file_changed":true}`, string(replacedRange))

	var short workspaceFileContentPage
	reviewPeerRead(t, ctx, client, workspacereviewpeer.Request{Operation: workspacereviewpeer.FilePreview, Path: "small.txt"}, &short)
	require.Equal(t, workspaceFileContentRange{Text: "read-only\n", Encoding: "utf8", NextOffset: 10, Size: 10}, short.Content)
	legacy := reviewPeerProjectCommand(root)
	legacy.Action, legacy.Scope, legacy.RelativePath, legacy.Limit = "file_content", "directory", "small.txt", workspacereviewpeer.MaxPreviewBytes
	content := d.runRemoteReview(ctx, legacy)
	require.Empty(t, content.Error)
	var viaHTTP workspaceFileContentPage
	require.NoError(t, json.Unmarshal(content.Page, &viaHTTP))
	require.Equal(t, viaHTTP, short)
	itemCommand := legacy
	itemCommand.Action = protocol.WorkspaceItemAction
	item := d.runRemoteReview(ctx, itemCommand)
	require.Empty(t, item.Error)
	require.NotNil(t, item.WorkspaceItem)
	require.Equal(t, short.Revision, item.WorkspaceItem.ContentRevision)
	pinned := workspacereviewpeer.Request{
		Operation: workspacereviewpeer.FilePreview, Path: "small.txt", ContentRevision: item.WorkspaceItem.ContentRevision,
	}
	var pinnedPage workspaceFileContentPage
	reviewPeerRead(t, ctx, client, pinned, &pinnedPage)
	require.Equal(t, short, pinnedPage)
	require.NoError(t, os.Rename(filepath.Join(root, "small.txt"), filepath.Join(root, "small-old.txt")))
	workspacePagingWrite(t, root, "small.txt", "replacement")
	replaced, err := client.Call(ctx, pinned)
	require.NoError(t, err)
	require.JSONEq(t, `{"file_changed":true}`, string(replaced))
	newItem := d.runRemoteReview(ctx, itemCommand)
	require.Empty(t, newItem.Error)
	require.NotNil(t, newItem.WorkspaceItem)
	require.NotEqual(t, item.WorkspaceItem.ContentRevision, newItem.WorkspaceItem.ContentRevision)
	t.Log("metadata revision matched the explicit preview and rejected a replacement at the same path")

	for _, name := range []string{
		"binary.txt", "control.txt", "invalid.txt", "invalid-at-eof.txt", ".git/config",
		".multica/workspace-handoff/private.txt", "stage-link/private.txt", "leaf-link.txt", "outside-link/outside.txt",
	} {
		t.Run(name, func(t *testing.T) {
			data, err := client.Call(ctx, workspacereviewpeer.Request{Operation: workspacereviewpeer.FilePreview, Path: name})
			require.ErrorIs(t, err, workspacereviewpeer.ErrFailed)
			require.Empty(t, data)
		})
	}
	t.Logf("metadata listing %d bytes without text, explicit preview %d encoded bytes for %d source bytes", len(rawList), len(rawPreview), len(large.Content.Text))
}

func TestWorkspaceReviewPeerPreviewHonorsBoundRootAndLease(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	d := reviewPeerTestDaemon(t, ctx)
	root := filepath.Join(t.TempDir(), "source")
	require.NoError(t, os.Mkdir(root, 0o700))
	workspacePagingWrite(t, root, "selected.txt", "authorized")
	command := reviewPeerProjectCommand(root)
	client, lease := openReviewPeer(t, ctx, d, command)
	read := workspacereviewpeer.Request{Operation: workspacereviewpeer.FilePreview, Path: "selected.txt"}
	var initial workspaceFileContentPage
	reviewPeerRead(t, ctx, client, read, &initial)
	require.Equal(t, "authorized", initial.Content.Text)

	foreign := command
	foreign.Action, foreign.ActorID = protocol.WorkspaceReviewPeerRefresh, "other"
	foreign.WorkspaceReviewPeer = &protocol.WorkspaceReviewPeerCommand{SessionID: lease.SessionID}
	refused := reviewPeerRelay(t, ctx, d, foreign)
	require.NotEmpty(t, refused.Error)
	require.Nil(t, refused.WorkspaceReviewPeer)

	require.NoError(t, os.Rename(root, root+"-old"))
	require.NoError(t, os.Mkdir(root, 0o700))
	workspacePagingWrite(t, root, "selected.txt", "replacement")
	copied, err := client.Call(ctx, read)
	require.ErrorIs(t, err, workspacereviewpeer.ErrClosed)
	require.Empty(t, copied)
	t.Log("foreign renewal and replaced bound root returned no preview")
}

func TestWorkspaceReviewPeerPreviewStopsAfterTaskLeaseClose(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	d := reviewPeerTestDaemon(t, ctx)
	root := createTaskDir(t, d.cfg.WorkspacesRoot, "ws1", "task1", nil)
	workspacePagingWrite(t, root, "owned.txt", "task preview")
	command := protocol.LocalReviewCommand{
		WorkspaceID: "ws1", RuntimeID: "runtime", ActorID: "member", TaskID: "task1", Scope: "run", Path: root,
	}
	client, lease := openReviewPeer(t, ctx, d, command)
	read := workspacereviewpeer.Request{Operation: workspacereviewpeer.FilePreview, Path: "owned.txt"}
	var page workspaceFileContentPage
	reviewPeerRead(t, ctx, client, read, &page)
	require.Equal(t, "task preview", page.Content.Text)
	command.Action = protocol.WorkspaceReviewPeerClose
	command.WorkspaceReviewPeer = &protocol.WorkspaceReviewPeerCommand{SessionID: lease.SessionID}
	closed := reviewPeerRelay(t, ctx, d, command)
	require.Empty(t, closed.Error)
	require.NoError(t, waitWorkspaceReviewClient(ctx, client))
	data, err := client.Call(ctx, read)
	require.ErrorIs(t, err, workspacereviewpeer.ErrClosed)
	require.Empty(t, data)
	t.Log("matching task lease close prevented further content reads")
}
