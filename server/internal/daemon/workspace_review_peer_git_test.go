package daemon

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/daemon/workspacefiles"
	"github.com/multica-ai/multica/server/internal/workspacereviewpeer"
	"github.com/stretchr/testify/require"
)

func TestWorkspaceReviewPeerGitUsesOnlyVersionsIssuedToTheExactCheckout(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	d := reviewPeerTestDaemon(t, ctx)
	repo := createWorktreeTestRepo(t)
	workspacePagingWrite(t, repo, "changed.txt", "before\n")
	worktreeTestGit(t, repo, "add", "changed.txt")
	worktreeTestGit(t, repo, "commit", "-m", "add base file")
	worktreeTestGit(t, repo, "checkout", "-b", "feature")
	workspacePagingWrite(t, repo, "changed.txt", "selected after\n")
	workspacePagingWrite(t, repo, "unvisited.txt", "unvisited bytes\n")
	worktreeTestGit(t, repo, "add", "--all")
	worktreeTestGit(t, repo, "commit", "-m", "make changes")

	binding := reviewPeerProjectCommand(repo)
	relay := binding
	relay.Action, relay.GitScope, relay.Target, relay.GitMetadataOnly, relay.Limit = "git_manifest", "branch", "main", true, 1
	httpManifest := d.runRemoteReview(ctx, relay)
	require.Empty(t, httpManifest.Error)
	client, _ := openReviewPeer(t, ctx, d, binding)
	var capabilities struct {
		GitReview bool `json:"git_review"`
	}
	reviewPeerRead(t, ctx, client, workspacereviewpeer.Request{Operation: workspacereviewpeer.GitReviewCapabilities}, &capabilities)
	require.True(t, capabilities.GitReview)

	call := func(request workspacereviewpeer.GitReviewRequest, limit uint16, into any) string {
		t.Helper()
		return reviewPeerRead(t, ctx, client, workspacereviewpeer.Request{Operation: workspacereviewpeer.GitReview, GitReviewRequest: request, Limit: limit}, into)
	}
	assertDenied := func(peer *workspacereviewpeer.Client, request workspacereviewpeer.GitReviewRequest) {
		t.Helper()
		raw, err := peer.Call(ctx, workspacereviewpeer.Request{Operation: workspacereviewpeer.GitReview, GitReviewRequest: request})
		require.ErrorIs(t, err, workspacereviewpeer.ErrFailed)
		require.Empty(t, raw)
	}
	var known pagedReviewManifest
	require.NoError(t, json.Unmarshal(httpManifest.Page, &known))
	assertDenied(client, workspacereviewpeer.GitReviewRequest{Action: "files", Target: "main", VersionID: known.VersionID})

	var manifest pagedReviewManifest
	data := call(workspacereviewpeer.GitReviewRequest{Action: "git_manifest", GitScope: "branch", Target: "main"}, 1, &manifest)
	require.Equal(t, known, manifest)
	require.True(t, manifest.GitMetadataOnly)
	require.True(t, manifest.Page.HasMore)
	require.Nil(t, manifest.Page.Files[0].New)
	require.NotContains(t, data, "selected after")
	require.Equal(t, "changed.txt", manifest.Page.Files[0].Path)

	var page pagedReviewManifest
	call(workspacereviewpeer.GitReviewRequest{Action: "files", Target: "main", VersionID: manifest.VersionID, Offset: manifest.Page.NextOffset}, 1, &page)
	require.Len(t, page.Page.Files, 1)
	require.Equal(t, "unvisited.txt", page.Page.Files[0].Path)
	require.False(t, page.Page.HasMore)

	selection := workspacereviewpeer.GitReviewRequest{Action: "git_manifest", VersionID: manifest.VersionID, Target: "main", FilePath: "changed.txt"}
	mismatch := selection
	mismatch.Target = "feature"
	assertDenied(client, mismatch)
	foreign, _ := openReviewPeer(t, ctx, d, binding)
	assertDenied(foreign, selection)
	workspacePagingWrite(t, repo, "changed.txt", "later HEAD\n")
	worktreeTestGit(t, repo, "add", "changed.txt")
	worktreeTestGit(t, repo, "commit", "-m", "advance head")
	var leaf pagedReviewManifest
	leafReply := call(selection, 0, &leaf)
	require.Equal(t, manifest.VersionID, leaf.ParentVersionID)
	require.Len(t, leaf.Page.Files, 1)
	require.Equal(t, manifest.Header, leaf.Header)

	patchRequest := workspacereviewpeer.GitReviewRequest{Action: "file", VersionID: leaf.VersionID, Target: "main", FilePath: "changed.txt"}
	mismatch = patchRequest
	mismatch.FilePath = "unvisited.txt"
	assertDenied(client, mismatch)
	assertDenied(foreign, patchRequest)
	var patch pagedReviewFile
	raw := call(patchRequest, 20, &patch)
	require.Contains(t, raw, "+selected after")
	require.NotContains(t, raw, "later HEAD")
	if grant := readGitTestGrant(t, leafReply); grant != "" {
		resume := patchRequest
		resume.Grant = grant
		var restored pagedReviewFile
		resumed := reviewPeerRead(t, ctx, foreign, workspacereviewpeer.Request{
			Operation: workspacereviewpeer.GitReview, GitReviewRequest: resume, Limit: 20,
		}, &restored)
		require.JSONEq(t, raw, resumed)
		wrongPath := resume
		wrongPath.FilePath = "unvisited.txt"
		assertDenied(foreign, wrongPath)
		wrongVersion := resume
		wrongVersion.VersionID = manifest.VersionID
		assertDenied(foreign, wrongVersion)
		forged := resume
		forged.Grant = grant[:16] + strings.Repeat("0", 64)
		assertDenied(foreign, forged)
		bindingForOtherActor := binding
		bindingForOtherActor.ActorID = "other-member"
		actorPeer, _ := openReviewPeer(t, ctx, d, bindingForOtherActor)
		assertDenied(actorPeer, resume)
		scope := workspaceReviewPeerScope{workspace: binding.WorkspaceID, runtime: binding.RuntimeID,
			actor: binding.ActorID, resource: binding.ProjectResourceID, path: binding.Path, root: binding.DirectoryRoot, kind: binding.Scope}
		target, err := d.resolveWorkspaceReviewPeerTarget(ctx, scope)
		require.NoError(t, err)
		expired := workspaceReviewGitProof{scope: scope, target: target, now: time.Now().Add(workspaceReviewPeerLifetime)}
		require.False(t, expired.accepts(resume), "expired grant accepted")
		t.Log("replacement received the exact pinned patch despite changed HEAD; wrong path, version, actor and token were denied")
	}
	relay.Action, relay.VersionID, relay.FilePath, relay.Limit = "file", leaf.VersionID, "changed.txt", 20
	relay.GitMetadataOnly, relay.GitScope = false, ""
	httpPatch := d.runRemoteReview(ctx, relay)
	require.Empty(t, httpPatch.Error)
	require.JSONEq(t, string(httpPatch.Page), raw)
	contextRequest := patchRequest
	contextRequest.Action = "context"
	var expanded pagedReviewFile
	rawContext := call(contextRequest, 20, &expanded)
	require.NotNil(t, expanded.Page)
	require.Equal(t, "selected after", expanded.Page.Lines[0].Text)
	relay.Action = "context"
	httpContext := d.runRemoteReview(ctx, relay)
	require.Empty(t, httpContext.Error)
	require.JSONEq(t, string(httpContext.Page), rawContext)
	var commit pagedReviewManifest
	call(workspacereviewpeer.GitReviewRequest{Action: "git_manifest", GitScope: "commit", CommitSHA: manifest.Header.Head}, 0, &commit)
	require.True(t, commit.Header.CommitOnly)
	require.Equal(t, manifest.Header.Head, commit.Header.Head)
	require.Equal(t, "", commit.Header.Target)
	t.Logf("real Pion metadata=%d, patch=%d, context=%d bytes match HTTP page JSON; cross-peer, wrong target, and unselected paths denied", len(data), len(raw), len(rawContext))

	directoryBinding := binding
	directoryBinding.Scope = "directory"
	directoryPeer, _ := openReviewPeer(t, ctx, d, directoryBinding)
	assertDenied(directoryPeer, workspacereviewpeer.GitReviewRequest{Action: "git_manifest", GitScope: "branch", Target: "main"})
	_, err := directoryPeer.Call(ctx, workspacereviewpeer.Request{Operation: workspacereviewpeer.GitReviewCapabilities})
	require.ErrorIs(t, err, workspacereviewpeer.ErrFailed)
}

func TestWorkspaceReviewPeerGitIndexRequiresPriorStatusAndPagesLargeDiff(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	d := reviewPeerTestDaemon(t, ctx)
	repo := createWorktreeTestRepo(t)
	workspacePagingWrite(t, repo, "working.txt", strings.Repeat("a", 18<<10)+"\n"+strings.Repeat("b", 18<<10)+"\n")
	client, _ := openReviewPeer(t, ctx, d, reviewPeerProjectCommand(repo))
	other, _ := openReviewPeer(t, ctx, d, reviewPeerProjectCommand(repo))

	var view localIndexView
	overview := workspacereviewpeer.Request{Operation: workspacereviewpeer.GitReview,
		GitReviewRequest: workspacereviewpeer.GitReviewRequest{Action: "index", IndexSide: "overview"}}
	indexReply := reviewPeerRead(t, ctx, client, overview, &view)
	require.Len(t, view.Status.Files, 1)
	require.Empty(t, view.UnstagedVersionID)
	selected := overview
	selected.IndexSide, selected.FilePath = "unstaged", "working.txt"
	selected.IndexID, selected.Head, selected.Branch = view.Status.IndexID, view.Status.Head, view.Status.Branch
	_, err := other.Call(ctx, selected)
	require.ErrorIs(t, err, workspacereviewpeer.ErrFailed)
	if grant := readGitTestGrant(t, indexReply); grant != "" {
		selected.Grant = grant
		client = other
	}
	view = localIndexView{}
	reviewPeerRead(t, ctx, client, selected, &view)
	require.NotEmpty(t, view.UnstagedVersionID)

	request := workspacereviewpeer.Request{Operation: workspacereviewpeer.GitReview, Limit: 100, GitReviewRequest: workspacereviewpeer.GitReviewRequest{
		Action: "file", VersionID: view.UnstagedVersionID, Target: view.Status.Branch, FilePath: "working.txt",
	}}
	var seenA, seenB bool
	for pages := 1; pages <= 10; pages++ {
		var patch pagedReviewFile
		data := reviewPeerRead(t, ctx, client, request, &patch)
		require.Less(t, len(data), workspacereviewpeer.MaxResponseBytes)
		require.NotNil(t, patch.Page)
		require.Equal(t, int64(request.Offset+len(patch.Page.Lines)), patch.Page.NextLine)
		for _, line := range patch.Page.Lines {
			seenA = seenA || strings.HasPrefix(line.Text, "+aaa")
			seenB = seenB || strings.HasPrefix(line.Text, "+bbb")
		}
		if !patch.Page.HasMore {
			require.Greater(t, pages, 1)
			require.True(t, seenA && seenB)
			t.Logf("large selected working diff split across %d Pion frames, with pinned line offsets", pages)
			return
		}
		require.NotEmpty(t, patch.Page.Lines)
		request.Offset = int(patch.Page.NextLine)
	}
	t.Fatal("bounded patch pages did not finish")
}

func readGitTestGrant(t *testing.T, data string) string {
	t.Helper()
	var reply struct {
		Grant string `json:"git_grant"`
	}
	require.NoError(t, json.Unmarshal([]byte(data), &reply))
	if workspacefiles.SupportsHandoff() {
		require.Len(t, reply.Grant, 80)
	} else {
		require.Empty(t, reply.Grant)
	}
	return reply.Grant
}
