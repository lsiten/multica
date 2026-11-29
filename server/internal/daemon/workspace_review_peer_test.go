package daemon

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/multica-ai/multica/server/internal/mirror"
	"github.com/multica-ai/multica/server/internal/runtimeproc"
	"github.com/multica-ai/multica/server/internal/workspacereviewpeer"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/pion/webrtc/v4"
	"github.com/stretchr/testify/require"
)

func TestWorkspaceReviewPeerRejectsUnownedOffers(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	d := reviewPeerTestDaemon(t, ctx)
	source := t.TempDir()
	client, offer, err := workspacereviewpeer.NewOffer(ctx, webrtc.Configuration{})
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, client.Close()) })
	command := reviewPeerProjectCommand(source)
	command.Action = protocol.WorkspaceReviewPeerOffer
	command.WorkspaceReviewPeer = &protocol.WorkspaceReviewPeerCommand{SDP: &protocol.MirrorSessionDescription{Type: "offer", SDP: offer.SDP}}

	wrongRoot := command
	wrongRoot.DirectoryRoot = t.TempDir()
	result := reviewPeerRelay(t, ctx, d, wrongRoot)
	require.Nil(t, result.WorkspaceReviewPeer)
	require.NotEmpty(t, result.Error)

	private := filepath.Join(source, ".multica", "workspace-handoff")
	require.NoError(t, os.MkdirAll(private, 0700))
	protected := command
	protected.Path, protected.DirectoryRoot = private, private
	result = reviewPeerRelay(t, ctx, d, protected)
	require.Nil(t, result.WorkspaceReviewPeer)
	require.NotEmpty(t, result.Error)

	d.environmentServiceOwner = false
	result = d.runRemoteReview(ctx, command)
	require.Nil(t, result.WorkspaceReviewPeer)
	require.NotEmpty(t, result.Error)
	t.Log("wrong project root, a directly bound private stage, and unmanaged mode each returned no SDP")
}

func TestWorkspaceReviewPeerGitMetadataWhileSnapshotGateIsBusy(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	d := reviewPeerTestDaemon(t, ctx)
	repo := createWorktreeTestRepo(t)
	worktreeTestGit(t, repo, "branch", "metadata-topic")
	head := worktreeTestGit(t, repo, "rev-parse", "HEAD")
	client, _ := openReviewPeer(t, ctx, d, reviewPeerProjectCommand(repo))

	release, locked := d.localPathLocks.guardReviewPaths([]string{repo})
	require.True(t, locked)
	defer release()
	require.True(t, localReviewOperations.TryLock())
	defer localReviewOperations.Unlock()
	read, stop := context.WithTimeout(ctx, time.Second)
	defer stop()
	var history workspaceReviewHistoryPage
	reviewPeerRead(t, read, client, workspacereviewpeer.Request{Operation: workspacereviewpeer.GitHistory, Limit: 1}, &history)
	require.Equal(t, head, history.Head)
	require.Len(t, history.Commits, 1)
	require.Equal(t, head, history.Commits[0].SHA)
	var branches workspaceReviewReferencesPage
	reviewPeerRead(t, read, client, workspacereviewpeer.Request{Operation: workspacereviewpeer.GitBranches, Limit: 8}, &branches)
	require.NotNil(t, branches.Branches)
	require.Contains(t, *branches.Branches, "refs/heads/metadata-topic")
	var repositories workspaceReviewReferencesPage
	reviewPeerRead(t, read, client, workspacereviewpeer.Request{Operation: workspacereviewpeer.GitRepositories, Limit: 8}, &repositories)
	require.NotNil(t, repositories.Repositories)
	require.Equal(t, []string{""}, *repositories.Repositories)
	var capability struct {
		GitReview bool `json:"git_review"`
	}
	reviewPeerRead(t, read, client, workspacereviewpeer.Request{Operation: workspacereviewpeer.GitReviewCapabilities}, &capability)
	require.True(t, capability.GitReview)
	// An index review still shares the gate with snapshot operations.
	index, stopIndex := context.WithTimeout(ctx, 150*time.Millisecond)
	defer stopIndex()
	data, err := client.Call(index, workspacereviewpeer.Request{Operation: workspacereviewpeer.GitReview,
		GitReviewRequest: workspacereviewpeer.GitReviewRequest{Action: "index", IndexSide: "overview"}})
	require.ErrorIs(t, err, context.DeadlineExceeded)
	require.Empty(t, data)
}

func TestWorkspaceReviewPeerReadsProjectCheckout(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	d := reviewPeerTestDaemon(t, ctx)
	before, err := os.ReadDir(d.cfg.WorkspacesRoot)
	require.NoError(t, err)
	repo := createWorktreeTestRepo(t)
	require.NoError(t, os.Mkdir(filepath.Join(repo, "docs"), 0700))
	workspacePagingWrite(t, repo, "docs/alpha.txt", "file-body-private")
	workspacePagingWrite(t, repo, "docs/beta.txt", "other-content")
	require.NoError(t, os.MkdirAll(filepath.Join(repo, ".multica/workspace-handoff"), 0700))
	workspacePagingWrite(t, repo, ".multica/workspace-handoff/staged.part", "private-stage")
	require.NoError(t, os.Symlink(filepath.Join(repo, ".multica"), filepath.Join(repo, "hidden-alias")))
	require.NoError(t, os.Symlink(t.TempDir(), filepath.Join(repo, "outside")))
	worktreeTestGit(t, repo, "branch", "review-topic")
	head := worktreeTestGit(t, repo, "rev-parse", "HEAD")
	started := time.Now()
	client, signal := openReviewPeer(t, ctx, d, reviewPeerProjectCommand(repo))
	t.Logf("opened real project peer with inline answer in %s (SDP %d bytes)", time.Since(started), len(signal.SDP.SDP))

	first := workspacereviewpeer.Request{Operation: workspacereviewpeer.ListDirectories, Path: "docs", Limit: 1}
	var page workspaceReviewDirectoryPage
	body := func() string {
		require.True(t, localReviewOperations.TryLock())
		defer localReviewOperations.Unlock()
		return reviewPeerRead(t, ctx, client, first, &page)
	}()
	require.Equal(t, "docs", page.Path)
	require.Equal(t, []workspaceDirectoryEntry{{
		Path: "docs/alpha.txt", Size: 17, ModifiedAtMS: workspacePagingModifiedAt(t, repo, "docs/alpha.txt"),
	}}, page.Entries)
	require.True(t, page.HasMore)
	require.NotEmpty(t, page.NextCursor)
	require.NotContains(t, body, "file-body-private")
	require.NotContains(t, body, repo)

	modified := time.Unix(1700000000, 0)
	require.NoError(t, os.Chtimes(filepath.Join(repo, "docs", "beta.txt"), modified, modified))
	first.Cursor = page.NextCursor
	var next workspaceReviewDirectoryPage
	func() {
		cache := &d.workspaceDirectoryCache
		cache.mu.Lock()
		location := cache.snapshots[0].location
		cache.mu.Unlock()
		release, err := cache.lockDirectoryScan(ctx, location)
		require.NoError(t, err)
		defer release()
		continuation, cancel := context.WithTimeout(ctx, time.Second)
		defer cancel()
		reviewPeerRead(t, continuation, client, first, &next)
	}()
	require.Equal(t, []workspaceDirectoryEntry{{
		Path: "docs/beta.txt", Size: 13, ModifiedAtMS: modified.UnixMilli(),
	}}, next.Entries)
	require.Empty(t, next.NextCursor)
	require.Equal(t, page.ListingRevision, next.ListingRevision)
	recursive := false
	relay := reviewPeerProjectCommand(repo)
	relay.Action, relay.Scope, relay.RelativePath = "workspace_files", "directory", first.Path
	relay.Recursive, relay.Limit = &recursive, 1
	relay.Offset, relay.SnapshotID = page.NextOffset, page.ListingRevision
	fallback := reviewPeerRelay(t, ctx, d, relay)
	require.Empty(t, fallback.Error)
	var relayPage workspaceDirectoryPage
	require.NoError(t, json.Unmarshal(fallback.Page, &relayPage))
	require.Equal(t, next.Entries, relayPage.Entries)
	require.Equal(t, next.ListingRevision, relayPage.ListingRevision)
	_, err = client.Call(ctx, workspacereviewpeer.Request{Operation: workspacereviewpeer.ListDirectories, Cursor: first.Cursor})
	require.ErrorIs(t, err, workspacereviewpeer.ErrFailed)
	require.NoError(t, os.Rename(filepath.Join(repo, "docs", "alpha.txt"), filepath.Join(repo, "docs", "gamma.txt")))
	stale, err := client.Call(ctx, first)
	require.NoError(t, err)
	require.JSONEq(t, `{"directory_changed":true}`, string(stale))
	fallback = reviewPeerRelay(t, ctx, d, relay)
	require.Contains(t, fallback.Error, errWorkspaceDirectoryListChanged.Error())
	require.Empty(t, fallback.Page)
	first.Cursor = ""
	var refreshed workspaceReviewDirectoryPage
	reviewPeerRead(t, ctx, client, first, &refreshed)
	require.NotEqual(t, page.ListingRevision, refreshed.ListingRevision)
	require.Equal(t, next.Entries, refreshed.Entries)

	for _, protected := range []string{".multica/workspace-handoff", "hidden-alias/workspace-handoff", "outside", ".git"} {
		got, err := client.Call(ctx, workspacereviewpeer.Request{Operation: workspacereviewpeer.ListDirectories, Path: protected})
		require.ErrorIs(t, err, workspacereviewpeer.ErrFailed)
		require.Empty(t, got)
	}
	var overview workspaceReviewOverview
	overviewBytes := reviewPeerRead(t, ctx, client, workspacereviewpeer.Request{Operation: workspacereviewpeer.GitOverview}, &overview)
	require.Equal(t, "main", overview.Branch)
	require.Equal(t, head, overview.Head)
	require.True(t, overview.Dirty)
	require.NotContains(t, overviewBytes, "alpha.txt")
	require.NotContains(t, overviewBytes, "private-stage")

	var refs workspaceReviewReferencesPage
	reviewPeerRead(t, ctx, client, workspacereviewpeer.Request{Operation: workspacereviewpeer.GitBranches}, &refs)
	require.NotNil(t, refs.Branches)
	require.Equal(t, []string{"refs/heads/main", "refs/heads/review-topic"}, *refs.Branches)

	var history workspaceReviewHistoryPage
	reviewPeerRead(t, ctx, client, workspacereviewpeer.Request{Operation: workspacereviewpeer.GitHistory, Ref: head}, &history)
	require.Equal(t, head, history.Head)
	require.Len(t, history.Commits, 1)
	require.Equal(t, "base", history.Commits[0].Subject)

	refs = workspaceReviewReferencesPage{}
	reviewPeerRead(t, ctx, client, workspacereviewpeer.Request{Operation: workspacereviewpeer.GitRepositories}, &refs)
	require.NotNil(t, refs.Repositories)
	require.Equal(t, []string{""}, *refs.Repositories)
	after, err := os.ReadDir(d.cfg.WorkspacesRoot)
	require.NoError(t, err)
	require.Equal(t, before, after)
	t.Logf("one peer served real paged directory and four Git operations; first directory result %d bytes, overview %d bytes; cursor/path escapes denied and no review cache or snapshot generated", len(body), len(overviewBytes))
}

func TestWorkspaceReviewPeerLeaseRequiresExactTaskBinding(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	d := reviewPeerTestDaemon(t, t.Context())
	repo := createTaskDir(t, d.cfg.WorkspacesRoot, "ws1", "task1", nil)
	workspacePagingWrite(t, repo, "owned.txt", "owned")
	instance := protocol.LocalReviewInstance(strings.Repeat("A", 26))
	command := protocol.LocalReviewCommand{
		WorkspaceID: "ws1", RuntimeID: "runtime", ActorID: "member", TaskID: "task1", Scope: "run", Path: repo,
		WorkspaceReviewPeer: &protocol.WorkspaceReviewPeerCommand{ClaimantInstance: instance, RequireClaimantInstance: true},
	}
	client, answer := openReviewPeer(t, ctx, d, command)
	require.Equal(t, instance, answer.RelayInstance)
	command.Action = protocol.WorkspaceReviewPeerRefresh
	command.WorkspaceReviewPeer = &protocol.WorkspaceReviewPeerCommand{SessionID: answer.SessionID, ClaimantInstance: instance}
	for _, change := range []func(*protocol.LocalReviewCommand){
		func(c *protocol.LocalReviewCommand) { c.ActorID = "other" },
		func(c *protocol.LocalReviewCommand) { c.WorkspaceID = "ws-other" },
		func(c *protocol.LocalReviewCommand) { c.TaskID = "task-other" },
		func(c *protocol.LocalReviewCommand) { c.Path = filepath.Dir(repo) },
		func(c *protocol.LocalReviewCommand) { c.Scope = "checkout" },
		func(c *protocol.LocalReviewCommand) { c.RuntimeID = "runtime-other" },
		func(c *protocol.LocalReviewCommand) {
			c.WorkspaceReviewPeer = &protocol.WorkspaceReviewPeerCommand{SessionID: answer.SessionID}
		},
	} {
		foreign := command
		change(&foreign)
		for _, action := range []string{protocol.WorkspaceReviewPeerRefresh, protocol.WorkspaceReviewPeerClose} {
			foreign.Action = action
			result := reviewPeerRelay(t, ctx, d, foreign)
			require.Empty(t, result.WorkspaceReviewPeer)
			require.NotEmpty(t, result.Error)
		}
	}
	refresh := reviewPeerRelay(t, ctx, d, command)
	require.Empty(t, refresh.Error)
	require.NotNil(t, refresh.WorkspaceReviewPeer)
	require.Equal(t, instance, refresh.WorkspaceReviewPeer.RelayInstance)
	require.True(t, refresh.WorkspaceReviewPeer.ExpiresAt.After(answer.ExpiresAt))
	require.WithinDuration(t, time.Now().Add(workspaceReviewPeerLease), refresh.WorkspaceReviewPeer.ExpiresAt, time.Second)
	require.Nil(t, refresh.WorkspaceReviewPeer.SDP)
	var page workspaceReviewDirectoryPage
	reviewPeerRead(t, ctx, client, workspacereviewpeer.Request{Operation: workspacereviewpeer.ListDirectories}, &page)
	require.Equal(t, []workspaceDirectoryEntry{{
		Path: "owned.txt", Size: 5, ModifiedAtMS: workspacePagingModifiedAt(t, command.Path, "owned.txt"),
	}}, page.Entries)
	command.Action = protocol.WorkspaceReviewPeerClose
	closed := reviewPeerRelay(t, ctx, d, command)
	require.Empty(t, closed.Error)
	require.NotNil(t, closed.WorkspaceReviewPeer)
	require.NoError(t, waitWorkspaceReviewClient(ctx, client))
	_, err := client.Call(ctx, workspacereviewpeer.Request{Operation: workspacereviewpeer.ListDirectories})
	require.ErrorIs(t, err, workspacereviewpeer.ErrClosed)
	command.Action = protocol.WorkspaceReviewPeerRefresh
	stale := reviewPeerRelay(t, ctx, d, command)
	require.Empty(t, stale.WorkspaceReviewPeer)
	require.NotEmpty(t, stale.Error)
	t.Log("mismatched actor/workspace/task/path/scope/runtime could neither refresh nor close; matched renewal preserved the channel and matched close rejected further reads")
}

func TestWorkspaceReviewPeerExternalTaskVerifiesBindingOncePerLease(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	repo := createWorktreeTestRepo(t)
	require.NoError(t, os.Mkdir(filepath.Join(repo, "docs"), 0700))
	head := worktreeTestGit(t, repo, "rev-parse", "HEAD")
	var checks atomic.Int32
	var revoked atomic.Bool
	d := reviewPeerTestDaemonWithAPI(t, ctx, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/daemon/runtimes/runtime/tasks/task1/review-binding" ||
			r.URL.Query().Get("directory_task_id") != "task1" || r.URL.Query().Get("path") != repo {
			http.Error(w, "wrong binding", http.StatusNotFound)
			return
		}
		checks.Add(1)
		if revoked.Load() {
			http.Error(w, "binding withdrawn", http.StatusForbidden)
			return
		}
		_ = json.NewEncoder(w).Encode(protocol.LocalReviewRuntimeBinding{
			WorkspaceID: "ws1", RuntimeID: "runtime", TaskID: "task1", AgentID: "agent",
		})
	}))
	command := protocol.LocalReviewCommand{
		WorkspaceID: "ws1", RuntimeID: "runtime", ActorID: "member",
		TaskID: "task1", Scope: "checkout", Path: repo,
	}
	client, answer := openReviewPeer(t, ctx, d, command)
	require.EqualValues(t, 1, checks.Load(), "offer must verify the external binding once")

	var listing workspaceReviewDirectoryPage
	reviewPeerRead(t, ctx, client, workspacereviewpeer.Request{Operation: workspacereviewpeer.ListDirectories}, &listing)
	require.Len(t, listing.Entries, 1)
	require.Equal(t, "docs", listing.Entries[0].Path)
	var history workspaceReviewHistoryPage
	reviewPeerRead(t, ctx, client, workspacereviewpeer.Request{Operation: workspacereviewpeer.GitHistory, Limit: 1}, &history)
	require.Equal(t, head, history.Head)
	require.EqualValues(t, 1, checks.Load(), "warm reads must check the local directory identity")

	command.Action = protocol.WorkspaceReviewPeerRefresh
	command.WorkspaceReviewPeer = &protocol.WorkspaceReviewPeerCommand{SessionID: answer.SessionID}
	result := reviewPeerRelay(t, ctx, d, command)
	require.Empty(t, result.Error)
	require.NotNil(t, result.WorkspaceReviewPeer)
	require.EqualValues(t, 2, checks.Load(), "renewal must verify the binding once again")

	revoked.Store(true)
	result = reviewPeerRelay(t, ctx, d, command)
	require.NotEmpty(t, result.Error)
	require.Nil(t, result.WorkspaceReviewPeer)
	require.EqualValues(t, 3, checks.Load(), "rejection must not retry the same binding")
	require.NoError(t, waitWorkspaceReviewClient(ctx, client))
	t.Log("one binding check per offer and renewal, no binding API call for warm directory or Git reads, and the withdrawn binding closed the peer")
}

func TestWorkspaceReviewPeerCloseAfterTransportRelease(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	d := reviewPeerTestDaemon(t, ctx)
	command := reviewPeerProjectCommand(t.TempDir())
	client, answer := openReviewPeer(t, ctx, d, command)
	id, err := uuid.Parse(answer.SessionID)
	require.NoError(t, err)
	require.NoError(t, client.Close())
	require.Eventually(t, func() bool {
		d.workspaceReviewPeers.mu.Lock()
		defer d.workspaceReviewPeers.mu.Unlock()
		return d.workspaceReviewPeers.sessions[id] == nil
	}, 5*time.Second, 10*time.Millisecond)

	command.Action = protocol.WorkspaceReviewPeerClose
	command.WorkspaceReviewPeer = &protocol.WorkspaceReviewPeerCommand{SessionID: answer.SessionID}
	for range 2 {
		closed := reviewPeerRelay(t, ctx, d, command)
		require.Empty(t, closed.Error)
		require.NotNil(t, closed.WorkspaceReviewPeer)
		require.Equal(t, answer.SessionID, closed.WorkspaceReviewPeer.SessionID)
		require.Nil(t, closed.WorkspaceReviewPeer.SDP)
	}

	command.Action = protocol.WorkspaceReviewPeerRefresh
	expired := reviewPeerRelay(t, ctx, d, command)
	require.NotEmpty(t, expired.Error)
	require.Nil(t, expired.WorkspaceReviewPeer)
}

func TestWorkspaceReviewPeerClosesWhenBoundDirectoryIsReplaced(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	d := reviewPeerTestDaemon(t, ctx)
	root := filepath.Join(t.TempDir(), "source")
	require.NoError(t, os.Mkdir(root, 0700))
	client, _ := openReviewPeer(t, ctx, d, reviewPeerProjectCommand(root))
	require.NoError(t, os.Rename(root, root+"-old"))
	require.NoError(t, os.Mkdir(root, 0700))
	workspacePagingWrite(t, root, "replacement-private.txt", "replacement")
	got, err := client.Call(ctx, workspacereviewpeer.Request{Operation: workspacereviewpeer.ListDirectories})
	require.ErrorIs(t, err, workspacereviewpeer.ErrClosed)
	require.Empty(t, got)
	t.Log("replacing the authorized directory at the same path closed the real peer without returning replacement metadata")
}

func TestWorkspaceReviewPeerPinsUnanchoredHistoryWhenHeadAdvances(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	d := reviewPeerTestDaemon(t, ctx)
	repo := createWorktreeTestRepo(t)
	previous := worktreeTestGit(t, repo, "rev-parse", "HEAD")
	worktreeTestGit(t, repo, "commit", "--allow-empty", "-m", "First page")
	client, _ := openReviewPeer(t, ctx, d, reviewPeerProjectCommand(repo))

	request := workspacereviewpeer.Request{Operation: workspacereviewpeer.GitHistory, Limit: 1}
	require.NoError(t, os.Mkdir(filepath.Join(repo, "nested"), 0o700))
	_, err := client.Call(ctx, workspacereviewpeer.Request{Operation: request.Operation, Path: "nested", Limit: request.Limit})
	require.ErrorIs(t, err, workspacereviewpeer.ErrFailed)
	var first workspaceReviewHistoryPage
	reviewPeerRead(t, ctx, client, request, &first)
	require.NotEmpty(t, first.NextCursor)
	require.Len(t, first.Commits, 1)
	require.Equal(t, first.Head, first.Commits[0].SHA)
	worktreeTestGit(t, repo, "commit", "--allow-empty", "-m", "New checkout head")

	request.Cursor = first.NextCursor
	var next workspaceReviewHistoryPage
	reviewPeerRead(t, ctx, client, request, &next)
	require.Equal(t, first.Head, next.Head)
	require.Len(t, next.Commits, 1)
	require.Equal(t, previous, next.Commits[0].SHA)
	require.False(t, next.HasMore)

	request.Cursor = ""
	var fresh workspaceReviewHistoryPage
	reviewPeerRead(t, ctx, client, request, &fresh)
	require.NotEqual(t, first.Head, fresh.Head)
	require.Len(t, fresh.Commits, 1)
	require.Equal(t, "New checkout head", fresh.Commits[0].Subject)

	worktreeTestGit(t, repo, "checkout", "--detach", previous)
	request.Cursor = first.NextCursor
	replaced, err := client.Call(ctx, request)
	require.NoError(t, err)
	require.JSONEq(t, `{"git_history_changed":true}`, string(replaced))
}

func TestWorkspaceReviewPeerRepositoryContinuationUsesOneDiscovery(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	d := reviewPeerTestDaemon(t, ctx)
	root := t.TempDir()
	for _, name := range []string{"alpha", "charlie"} {
		require.NoError(t, os.MkdirAll(filepath.Join(root, name, ".git"), 0700))
	}
	client, _ := openReviewPeer(t, ctx, d, reviewPeerProjectCommand(root))
	request := workspacereviewpeer.Request{Operation: workspacereviewpeer.GitRepositories, Limit: 1}
	var first workspaceReviewReferencesPage
	reviewPeerRead(t, ctx, client, request, &first)
	require.NotEmpty(t, first.NextCursor)
	require.NotNil(t, first.Repositories)
	require.Equal(t, []string{"alpha"}, *first.Repositories)
	require.NoError(t, os.MkdirAll(filepath.Join(root, "bravo", ".git"), 0700))

	continuation := request
	continuation.Cursor = first.NextCursor
	var last workspaceReviewReferencesPage
	reviewPeerRead(t, ctx, client, continuation, &last)
	require.NotNil(t, last.Repositories)
	require.Equal(t, []string{"charlie"}, *last.Repositories)
	require.False(t, last.HasMore)
	require.Len(t, first.Revision, 64)
	require.Equal(t, first.Revision, last.Revision)

	request.Limit = 100
	var refreshed workspaceReviewReferencesPage
	reviewPeerRead(t, ctx, client, request, &refreshed)
	require.NotNil(t, refreshed.Repositories)
	require.Equal(t, []string{"alpha", "bravo", "charlie"}, *refreshed.Repositories)
	_, err := client.Call(ctx, continuation)
	require.ErrorIs(t, err, workspacereviewpeer.ErrFailed)
}

func TestWorkspaceRepositoryDiscoveryIgnoresPrivateTransferStages(t *testing.T) {
	root := t.TempDir()
	source := createWorktreeTestRepo(t)
	checkout := filepath.Join(root, "checkout")
	worktreeTestGit(t, source, "worktree", "add", "-b", "discovery", checkout)
	stage := filepath.Join(root, ".multica", "workspace-handoff", "staged-folder")
	require.NoError(t, os.MkdirAll(stage, 0700))
	for i := range 10000 {
		require.NoError(t, os.WriteFile(filepath.Join(stage, fmt.Sprint(i)), nil, 0600))
	}

	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	d := reviewPeerTestDaemon(t, ctx)
	command := reviewPeerProjectCommand(root)

	t.Run("peer", func(t *testing.T) {
		client, _ := openReviewPeer(t, ctx, d, command)
		var page workspaceReviewReferencesPage
		reviewPeerRead(t, ctx, client, workspacereviewpeer.Request{Operation: workspacereviewpeer.GitRepositories}, &page)
		require.NotNil(t, page.Repositories)
		require.Equal(t, []string{"checkout"}, *page.Repositories)
	})
	t.Run("compatibility", func(t *testing.T) {
		command.Action = "repositories"
		result := reviewPeerRelay(t, ctx, d, command)
		require.Empty(t, result.Error)
		var page workspaceReviewReferencesPage
		require.NoError(t, json.Unmarshal(result.Page, &page))
		require.NotNil(t, page.Repositories)
		require.Equal(t, []string{checkout}, *page.Repositories)
	})
}

func TestWorkspaceReviewPeerBranchContinuationRejectsChangedRefList(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	d := reviewPeerTestDaemon(t, ctx)
	repo := createWorktreeTestRepo(t)
	worktreeTestGit(t, repo, "branch", "dev")
	client, _ := openReviewPeer(t, ctx, d, reviewPeerProjectCommand(repo))

	request := workspacereviewpeer.Request{Operation: workspacereviewpeer.GitBranches, Limit: 1}
	var first workspaceReviewReferencesPage
	reviewPeerRead(t, ctx, client, request, &first)
	require.Len(t, first.Revision, 64)
	require.NotEmpty(t, first.NextCursor)
	require.NotNil(t, first.Branches)
	require.Equal(t, []string{"refs/heads/dev"}, *first.Branches)

	request.Cursor = first.NextCursor
	var next workspaceReviewReferencesPage
	reviewPeerRead(t, ctx, client, request, &next)
	require.Equal(t, first.Revision, next.Revision)
	require.NotNil(t, next.Branches)
	require.Equal(t, []string{"refs/heads/main"}, *next.Branches)
	require.False(t, next.HasMore)

	worktreeTestGit(t, repo, "branch", "a-new-branch")
	_, err := client.Call(ctx, request)
	require.ErrorIs(t, err, workspacereviewpeer.ErrFailed)
	request.Cursor = ""
	var refreshed workspaceReviewReferencesPage
	reviewPeerRead(t, ctx, client, request, &refreshed)
	require.NotEqual(t, first.Revision, refreshed.Revision)
	require.NotNil(t, refreshed.Branches)
	require.Equal(t, []string{"refs/heads/a-new-branch"}, *refreshed.Branches)
}

func TestWorkspaceReviewPeerPaginatesLargeHistoryAndClosesOnShutdown(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	life, shutdown := context.WithCancel(ctx)
	defer shutdown()
	d := reviewPeerTestDaemon(t, life)
	repo := createWorktreeTestRepo(t)
	subject := strings.Repeat("a", 18<<10)
	messages := t.TempDir()
	for _, message := range []string{subject, strings.Repeat("b", 18<<10), strings.Repeat("c", 33<<10)} {
		workspacePagingWrite(t, messages, "message.txt", message)
		worktreeTestGit(t, repo, "commit", "--allow-empty", "-F", filepath.Join(messages, "message.txt"))
	}
	client, _ := openReviewPeer(t, ctx, d, reviewPeerProjectCommand(repo))
	request := workspacereviewpeer.Request{Operation: workspacereviewpeer.GitHistory}
	got, err := client.Call(ctx, request)
	require.ErrorIs(t, err, workspacereviewpeer.ErrTooLarge)
	require.Empty(t, got)

	request.Ref = worktreeTestGit(t, repo, "rev-parse", "HEAD~")
	var first workspaceReviewHistoryPage
	data := reviewPeerRead(t, ctx, client, request, &first)
	require.Len(t, first.Commits, 1)
	require.Len(t, first.Commits[0].Subject, len(subject))
	require.NotEmpty(t, first.NextCursor)
	require.Less(t, len(data), workspacereviewpeer.MaxResponseBytes)
	request.Cursor = first.NextCursor
	var page workspaceReviewHistoryPage
	reviewPeerRead(t, ctx, client, request, &page)
	require.NotEmpty(t, page.Commits)
	require.Equal(t, subject, page.Commits[0].Subject)
	shutdown()
	require.NoError(t, waitWorkspaceReviewClient(ctx, client))
	t.Logf("33 KiB history item rejected, independent bounded page %d bytes; cursor continued history and runtime shutdown closed the channel", len(data))
}

func reviewPeerTestDaemon(t *testing.T, life context.Context) *Daemon {
	t.Helper()
	return reviewPeerTestDaemonWithAPI(t, life, http.NotFoundHandler())
}

func reviewPeerTestDaemonWithAPI(t *testing.T, life context.Context, handler http.Handler) *Daemon {
	t.Helper()
	d := newGCTestDaemon(t, handler)
	d.rootCtx = life
	d.environmentServiceOwner = true
	d.workspaces = map[string]*workspaceState{"ws1": {runtimeIDs: []string{"runtime"}}}
	d.runtimeIndex = map[string]Runtime{"runtime": {ID: "runtime"}}
	return d
}

func reviewPeerProjectCommand(repo string) protocol.LocalReviewCommand {
	return protocol.LocalReviewCommand{
		WorkspaceID: "ws1", RuntimeID: "runtime", ActorID: "member", ProjectResourceID: "resource", Scope: "checkout", Path: repo, DirectoryRoot: repo,
	}
}

func reviewPeerRead(t *testing.T, ctx context.Context, client *workspacereviewpeer.Client, request workspacereviewpeer.Request, into any) string {
	t.Helper()
	data, err := client.Call(ctx, request)
	require.NoError(t, err)
	require.NoError(t, json.Unmarshal(data, into))
	return string(data)
}

func openReviewPeer(t *testing.T, ctx context.Context, d *Daemon, command protocol.LocalReviewCommand) (*workspacereviewpeer.Client, *protocol.WorkspaceReviewPeerResult) {
	t.Helper()
	return openReviewPeerWithICE(t, ctx, d, command, nil)
}

func openReviewPeerWithICE(t *testing.T, ctx context.Context, d *Daemon, command protocol.LocalReviewCommand, ice *protocol.MirrorICEConfig) (*workspacereviewpeer.Client, *protocol.WorkspaceReviewPeerResult) {
	t.Helper()
	var config webrtc.Configuration
	if ice != nil {
		config = mirror.ICEConfigFromProtocol(*ice).Pion()
	}
	client, offer, err := workspacereviewpeer.NewOffer(ctx, config)
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, client.Close()) })
	command.Action = protocol.WorkspaceReviewPeerOffer
	var signal protocol.WorkspaceReviewPeerCommand
	if command.WorkspaceReviewPeer != nil {
		signal = *command.WorkspaceReviewPeer
	}
	signal.ICE, signal.SDP = ice, &protocol.MirrorSessionDescription{Type: "offer", SDP: offer.SDP}
	command.WorkspaceReviewPeer = &signal

	relayContext, finishRelay := context.WithCancel(ctx)
	defer finishRelay()
	result := reviewPeerRelay(t, relayContext, d, command)
	finishRelay()
	require.Empty(t, result.Error)
	require.NotNil(t, result.WorkspaceReviewPeer)
	answer := result.WorkspaceReviewPeer
	require.NotNil(t, answer.SDP)
	require.NotEmpty(t, answer.SessionID)
	require.NoError(t, client.ApplyAnswer(ctx, webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: answer.SDP.SDP}))
	return client, answer
}

func reviewPeerRelay(t *testing.T, ctx context.Context, d *Daemon, command protocol.LocalReviewCommand) protocol.LocalReviewResult {
	t.Helper()
	payload, err := json.Marshal(command)
	require.NoError(t, err)
	owner := environmentProcessService{daemon: d}
	data, controlErr := owner.reviewRequest(ctx, runtimeproc.Request{Operation: "review.read", Payload: payload})
	if controlErr != nil {
		return protocol.LocalReviewResult{Error: controlErr.Message}
	}
	var response reviewRunResponse
	require.NoError(t, json.Unmarshal(data, &response))
	require.NotNil(t, response.Result)
	require.Nil(t, response.Artifact)
	return *response.Result
}

func waitWorkspaceReviewClient(ctx context.Context, client *workspacereviewpeer.Client) error {
	select {
	case <-client.Done():
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}
