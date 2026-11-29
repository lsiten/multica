package daemon

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/multica-ai/multica/server/internal/daemon/localreview"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/stretchr/testify/require"
)

const gitHandoffFixtureRepo = "https://git.example.test/Team/repo.git"

type gitHandoffRuntimeFixture struct {
	source, target                  *Daemon
	sourceCommand, targetCommand    protocol.LocalReviewCommand
	sourcePath, targetPath, staging string
	base, selected, later           string
}

func makeGitHandoffRuntimeFixture(t *testing.T) gitHandoffRuntimeFixture {
	t.Helper()
	f := gitHandoffRuntimeFixture{
		sourcePath: filepath.Join(t.TempDir(), "repo"), targetPath: filepath.Join(t.TempDir(), "repo"), staging: t.TempDir(),
	}
	t.Setenv("TMPDIR", f.staging)
	t.Setenv("TMP", f.staging)
	require.NoError(t, os.Mkdir(f.sourcePath, 0o700))
	require.NoError(t, os.Mkdir(f.targetPath, 0o700))
	worktreeTestGit(t, f.sourcePath, "init", "-b", "main")
	worktreeTestGit(t, f.sourcePath, "config", "user.name", "Bundle Fixture")
	worktreeTestGit(t, f.sourcePath, "config", "user.email", "bundle@example.test")
	worktreeTestGit(t, f.sourcePath, "remote", "add", "origin", "git@git.example.test:Team/repo.git")
	f.base = f.commit(t, "base")
	worktreeTestGit(t, f.targetPath, "clone", "--no-local", "--single-branch", "--branch", "main", "--", f.sourcePath, ".")
	worktreeTestGit(t, f.targetPath, "remote", "set-url", "origin", gitHandoffFixtureRepo)
	f.selected = f.commit(t, "selected")
	f.later = f.commit(t, "later")
	selection := protocol.WorkspaceGitHandoffSelection{
		TransferID: uuid.NewString(), ProjectID: "project", RepositoryID: "registered-repository",
		RepoURL: gitHandoffFixtureRepo, BaseOID: f.base, HeadOID: f.selected,
	}
	f.source = gitHandoffRuntimeOwner(t, "source-runtime")
	f.target = gitHandoffRuntimeOwner(t, "target-runtime")
	f.sourceCommand = gitHandoffRuntimeCommand(f.sourcePath, "source", selection)
	f.sourceCommand.Action = protocol.WorkspaceGitHandoffSourceOffer
	f.targetCommand = gitHandoffRuntimeCommand(f.targetPath, "target", selection)
	f.targetCommand.Action = protocol.WorkspaceGitHandoffTargetOffer
	return f
}

func gitHandoffRuntimeOwner(t *testing.T, runtime string) *Daemon {
	t.Helper()
	return &Daemon{
		environmentServiceOwner: true, rootCtx: t.Context(), localPathLocks: NewLocalPathLocker(),
		runtimeIndex: map[string]Runtime{runtime: {ID: runtime}},
		workspaces:   map[string]*workspaceState{"workspace": {runtimeIDs: []string{runtime}}},
	}
}

func gitHandoffRuntimeCommand(path, role string, selection protocol.WorkspaceGitHandoffSelection) protocol.LocalReviewCommand {
	return protocol.LocalReviewCommand{
		ID: "download", ClaimToken: "relay-token", WorkspaceID: "workspace", RuntimeID: role + "-runtime",
		ActorID: "actor", ProjectResourceID: role + "-resource", Scope: "checkout",
		Path: path, DirectoryRoot: filepath.Dir(path),
		WorkspaceGitHandoff: &protocol.WorkspaceGitHandoffCommand{WorkspaceGitHandoffSelection: selection},
	}
}

func (f gitHandoffRuntimeFixture) commit(t *testing.T, content string) string {
	t.Helper()
	require.NoError(t, os.WriteFile(filepath.Join(f.sourcePath, "file.txt"), []byte(content), 0o600))
	worktreeTestGit(t, f.sourcePath, "add", "file.txt")
	worktreeTestGit(t, f.sourcePath, "commit", "-m", content)
	return worktreeTestGit(t, f.sourcePath, "rev-parse", "HEAD")
}

func gitHandoffRequireResponse(t *testing.T, result protocol.LocalReviewResult) *protocol.WorkspaceGitHandoffResult {
	t.Helper()
	require.Empty(t, result.Error)
	require.Equal(t, "relay-token", result.ClaimToken)
	require.Nil(t, result.Page)
	require.Nil(t, result.Review)
	require.Nil(t, result.Edit)
	require.NotNil(t, result.WorkspaceGitHandoff)
	return result.WorkspaceGitHandoff
}

func gitHandoffFollowup(command protocol.LocalReviewCommand, action, session string) protocol.LocalReviewCommand {
	command.Action = action
	command.WorkspaceGitHandoff = &protocol.WorkspaceGitHandoffCommand{
		WorkspaceGitHandoffSelection: command.WorkspaceGitHandoff.WorkspaceGitHandoffSelection, SessionID: session,
	}
	return command
}

func gitHandoffTargetOffer(command protocol.LocalReviewCommand, offer *protocol.WorkspaceGitHandoffResult) protocol.LocalReviewCommand {
	signal := *command.WorkspaceGitHandoff
	signal.SDP, signal.Size, signal.SHA256 = offer.SDP, offer.Size, offer.SHA256
	signal.Windowed = offer.Windowed
	command.WorkspaceGitHandoff = &signal
	return command
}

type writableGitCheckout struct {
	head, branch, branches     string
	index, worktree, untracked []byte
}

func dirtyGitHandoffCheckout(t *testing.T, path string) writableGitCheckout {
	t.Helper()
	require.NoError(t, os.WriteFile(filepath.Join(path, "file.txt"), []byte("staged"), 0o600))
	worktreeTestGit(t, path, "add", "file.txt")
	require.NoError(t, os.WriteFile(filepath.Join(path, "file.txt"), []byte("unstaged"), 0o600))
	require.NoError(t, os.WriteFile(filepath.Join(path, "dirty"), []byte("untracked"), 0o600))
	return readGitHandoffCheckout(t, path)
}

func readGitHandoffCheckout(t *testing.T, path string) writableGitCheckout {
	t.Helper()
	read := func(name string) []byte {
		data, err := os.ReadFile(filepath.Join(path, name))
		require.NoError(t, err)
		return data
	}
	return writableGitCheckout{
		head: worktreeTestGit(t, path, "rev-parse", "HEAD"), branch: worktreeTestGit(t, path, "symbolic-ref", "HEAD"),
		branches: worktreeTestGit(t, path, "for-each-ref", "--format=%(refname):%(objectname)", "refs/heads", "refs/tags", "refs/remotes"),
		index:    read(".git/index"), worktree: read("file.txt"), untracked: read("dirty"),
	}
}

func gitHandoffWaitForState(t *testing.T, ctx context.Context, daemon *Daemon, command protocol.LocalReviewCommand, state protocol.WorkspaceGitHandoffState) *protocol.WorkspaceGitHandoffResult {
	t.Helper()
	return gitHandoffWaitForReceipt(t, ctx, func() protocol.LocalReviewResult { return daemon.runRemoteReview(ctx, command) }, state)
}

func gitHandoffWaitForReceipt(t *testing.T, ctx context.Context, status func() protocol.LocalReviewResult, state protocol.WorkspaceGitHandoffState) *protocol.WorkspaceGitHandoffResult {
	t.Helper()
	var last protocol.LocalReviewResult
	ok := false
	ticker := time.NewTicker(10 * time.Millisecond)
	defer ticker.Stop()
	for !ok {
		last = status()
		ok = last.Error == "" && last.WorkspaceGitHandoff != nil && last.WorkspaceGitHandoff.State == state
		if ok {
			break
		}
		if last.WorkspaceGitHandoff != nil && last.WorkspaceGitHandoff.Error != "" && last.WorkspaceGitHandoff.State != state {
			t.Fatalf("unexpected receipt %#v", last.WorkspaceGitHandoff)
		}
		select {
		case <-ctx.Done():
			t.Fatalf("timed out awaiting %s, receipt=%+v, command error=%s", state, last.WorkspaceGitHandoff, last.Error)
		case <-ticker.C:
		}
	}
	return gitHandoffRequireResponse(t, last)
}

func gitHandoffNoPublication(t *testing.T, f gitHandoffRuntimeFixture) {
	t.Helper()
	require.Empty(t, worktreeTestGit(t, f.targetPath, "for-each-ref", "refs/multica/handoffs"))
	require.Error(t, exec.Command("git", "-C", f.targetPath, "cat-file", "-e", f.selected).Run())
}

func gitHandoffNoStages(t *testing.T, path string) {
	t.Helper()
	entries, err := os.ReadDir(path)
	require.NoError(t, err)
	require.Empty(t, entries, "Git handoff left private staging files")
}

func TestWorkspaceGitHandoffPublishesOnlySelectedCommitAcrossManagedRuntimes(t *testing.T) {
	f := makeGitHandoffRuntimeFixture(t)
	f.sourceCommand.WorkspaceGitHandoff.Windowed = true
	ctx, stop := context.WithTimeout(t.Context(), 20*time.Second)
	defer stop()
	sourceBefore := dirtyGitHandoffCheckout(t, f.sourcePath)
	targetBefore := dirtyGitHandoffCheckout(t, f.targetPath)
	offer := gitHandoffRequireResponse(t, f.source.runRemoteReview(ctx, f.sourceCommand))
	require.Equal(t, protocol.WorkspaceGitHandoffOffered, offer.State)
	require.Positive(t, *offer.Size)
	require.Len(t, offer.SHA256, 64)
	require.Equal(t, "offer", offer.SDP.Type)
	require.True(t, offer.Windowed)
	require.Empty(t, offer.IsolatedRef)
	require.Equal(t, errWorkspaceGitHandoffBusy.Error(), f.source.runRemoteReview(ctx, f.sourceCommand).Error)

	targetOffer := gitHandoffTargetOffer(f.targetCommand, offer)
	answer := gitHandoffRequireResponse(t, f.target.runRemoteReview(ctx, targetOffer))
	require.Equal(t, protocol.WorkspaceGitHandoffReceiving, answer.State)
	require.Equal(t, "answer", answer.SDP.Type)
	require.True(t, answer.Windowed)
	require.Empty(t, answer.IsolatedRef)

	sourceAnswer := gitHandoffFollowup(f.sourceCommand, protocol.WorkspaceGitHandoffSourceAnswer, offer.SessionID)
	sourceAnswer.WorkspaceGitHandoff.SDP = answer.SDP
	wrong := sourceAnswer
	wrong.ActorID = "different-actor"
	require.Equal(t, errWorkspaceGitHandoffSession.Error(), f.source.runRemoteReview(ctx, wrong).Error)
	wrong = sourceAnswer
	wrong.WorkspaceGitHandoff = &protocol.WorkspaceGitHandoffCommand{
		SessionID: offer.SessionID, SDP: answer.SDP, WorkspaceGitHandoffSelection: sourceAnswer.WorkspaceGitHandoff.WorkspaceGitHandoffSelection,
	}
	wrong.WorkspaceGitHandoff.HeadOID = f.later
	require.Equal(t, errWorkspaceGitHandoffSession.Error(), f.source.runRemoteReview(ctx, wrong).Error)
	sourceStatus := gitHandoffFollowup(f.sourceCommand, protocol.WorkspaceGitHandoffSourceStatus, offer.SessionID)
	require.Equal(t, protocol.WorkspaceGitHandoffOffered, gitHandoffRequireResponse(t, f.source.runRemoteReview(ctx, sourceStatus)).State)
	gitHandoffNoPublication(t, f)
	require.Equal(t, protocol.WorkspaceGitHandoffSending, gitHandoffRequireResponse(t, f.source.runRemoteReview(ctx, sourceAnswer)).State)

	targetStatus := gitHandoffFollowup(f.targetCommand, protocol.WorkspaceGitHandoffTargetStatus, answer.SessionID)
	wrongReceipt := targetStatus
	wrongReceipt.ProjectResourceID = "unrelated-resource"
	require.Equal(t, errWorkspaceGitHandoffSession.Error(), f.target.runRemoteReview(ctx, wrongReceipt).Error)
	targetReceipt := gitHandoffWaitForState(t, ctx, f.target, targetStatus, protocol.WorkspaceGitHandoffPublished)
	require.False(t, targetReceipt.ExpiresAt.Before(answer.ExpiresAt.Add(protocol.WorkspaceHandoffReceiptGrace)),
		"the target dropped its receipt before the API's recovery window closed")
	sourceReceipt := gitHandoffWaitForState(t, ctx, f.source, sourceStatus, protocol.WorkspaceGitHandoffStaged)
	wantRef := "refs/multica/handoffs/" + f.targetCommand.WorkspaceGitHandoff.TransferID
	require.Equal(t, wantRef, targetReceipt.IsolatedRef)
	require.Empty(t, sourceReceipt.IsolatedRef)
	require.Equal(t, f.selected, worktreeTestGit(t, f.targetPath, "rev-parse", wantRef))
	require.Equal(t, "selected", worktreeTestGit(t, f.targetPath, "show", wantRef+":file.txt"))
	require.Error(t, exec.Command("git", "-C", f.targetPath, "cat-file", "-e", f.later).Run())
	require.Equal(t, sourceBefore, readGitHandoffCheckout(t, f.sourcePath))
	require.Equal(t, targetBefore, readGitHandoffCheckout(t, f.targetPath))
	require.Empty(t, worktreeTestGit(t, f.sourcePath, "for-each-ref", "refs/multica"))
	gitHandoffNoStages(t, f.staging)
	t.Logf("source/target %s/%s delivered %d bytes sha256=%s base=%s exact_selected_oid=%s isolated_ref=%s", f.sourceCommand.RuntimeID, f.targetCommand.RuntimeID, *offer.Size, offer.SHA256, f.base, f.selected, wantRef)
}

func TestWorkspaceGitHandoffRejectsInvalidTargetBindingBeforeICE(t *testing.T) {
	for _, tc := range []struct {
		name, want string
		invalidate func(*protocol.LocalReviewCommand)
	}{
		{"wrong origin with same base", localreview.ErrGitHandoffIdentity.Error(), func(c *protocol.LocalReviewCommand) {
			c.WorkspaceGitHandoff.RepoURL = "https://git.example.test/Team/other.git"
		}},
		{"missing base", localreview.ErrGitHandoffBase.Error(), func(c *protocol.LocalReviewCommand) { c.WorkspaceGitHandoff.BaseOID = fmt.Sprintf("%040d", 1) }},
		{"outside project root", errWorkspaceGitHandoffScope.Error(), nil},
		{"foreign runtime", "runtime is no longer registered here", func(c *protocol.LocalReviewCommand) { c.RuntimeID = "source-runtime" }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := makeGitHandoffRuntimeFixture(t)
			ctx, stop := context.WithTimeout(t.Context(), 10*time.Second)
			defer stop()
			offer := gitHandoffRequireResponse(t, f.source.runRemoteReview(ctx, f.sourceCommand))
			command := gitHandoffTargetOffer(f.targetCommand, offer)
			if tc.invalidate == nil {
				command.DirectoryRoot = t.TempDir()
			} else {
				tc.invalidate(&command)
			}
			refused := f.target.runRemoteReview(ctx, command)
			require.Equal(t, tc.want, refused.Error)
			require.Nil(t, refused.WorkspaceGitHandoff)
			cancel := gitHandoffFollowup(f.sourceCommand, protocol.WorkspaceGitHandoffSourceCancel, offer.SessionID)
			require.Equal(t, protocol.WorkspaceGitHandoffCanceled, gitHandoffRequireResponse(t, f.source.runRemoteReview(ctx, cancel)).State)
			gitHandoffNoPublication(t, f)
			gitHandoffNoStages(t, f.staging)
		})
	}
}
