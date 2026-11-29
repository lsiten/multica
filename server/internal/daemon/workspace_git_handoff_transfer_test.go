package daemon

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/daemon/localreview"
	"github.com/multica-ai/multica/server/internal/runtimeproc"
	"github.com/multica-ai/multica/server/internal/workspacetransfer"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/pion/webrtc/v4"
	"github.com/stretchr/testify/require"
)

func TestWorkspaceGitHandoffReportsStagedBytesBeforePublishingRef(t *testing.T) {
	t.Run("target stays on base", func(t *testing.T) { testWorkspaceGitHandoffAfterStaging(t, false) })
	t.Run("target HEAD changes mid-transfer", func(t *testing.T) { testWorkspaceGitHandoffAfterStaging(t, true) })
}

func testWorkspaceGitHandoffAfterStaging(t *testing.T, changeHead bool) {
	t.Helper()
	f := makeGitHandoffRuntimeFixture(t)
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	scope := workspaceGitHandoffScope{selection: f.sourceCommand.WorkspaceGitHandoff.WorkspaceGitHandoffSelection}
	artifact, err := localreview.ExportGitHandoff(ctx, scope.repository(f.sourcePath), t.TempDir())
	require.NoError(t, err)
	bundle, err := os.Open(artifact.Path)
	require.NoError(t, err)
	defer bundle.Close()
	manifest, err := gitHandoffManifest(&artifact.Size, artifact.SHA256)
	require.NoError(t, err)
	sender, offer, err := workspacetransfer.NewOffer(ctx, webrtc.Configuration{})
	require.NoError(t, err)
	defer sender.Close()
	command := gitHandoffTargetOffer(f.targetCommand, &protocol.WorkspaceGitHandoffResult{
		Size: &artifact.Size, SHA256: artifact.SHA256, SDP: &protocol.MirrorSessionDescription{Type: "offer", SDP: offer.SDP},
	})
	answer := gitHandoffRequireResponse(t, f.target.runRemoteReview(ctx, command))
	require.Equal(t, &protocol.WorkspaceTransferProgress{TotalBytes: artifact.Size}, answer.Progress)
	require.NoError(t, sender.ApplyAnswer(ctx, webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: answer.SDP.SDP}))
	status := gitHandoffFollowup(command, protocol.WorkspaceGitHandoffTargetStatus, answer.SessionID)
	partial := artifact.Size / 2
	rest, resume := io.Pipe()
	defer rest.Close()
	defer resume.Close()
	sent := make(chan error, 1)
	go func() {
		defer rest.Close()
		sent <- sender.Send(ctx, workspacetransfer.Source{Manifest: manifest, Reader: io.MultiReader(io.LimitReader(bundle, partial), rest)})
	}()
	require.Eventually(t, func() bool {
		receipt := f.target.runRemoteReview(ctx, status).WorkspaceGitHandoff
		return receipt != nil && receipt.State == protocol.WorkspaceGitHandoffReceiving &&
			receipt.IsolatedRef == "" && receipt.Progress != nil &&
			receipt.Progress.ReceivedBytes == partial && receipt.Progress.TotalBytes == artifact.Size
	}, 5*time.Second, 25*time.Millisecond)
	gitHandoffNoPublication(t, f)
	t.Logf("target reported %d of %d staged Git bundle bytes with no published ref", partial, artifact.Size)
	if changeHead {
		worktreeTestGit(t, f.targetPath, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--allow-empty", "-m", "target changed during transfer")
	}
	targetHead := worktreeTestGit(t, f.targetPath, "rev-parse", "HEAD")
	_, err = io.Copy(resume, bundle)
	require.NoError(t, err)
	require.NoError(t, resume.Close())
	require.NoError(t, <-sent)
	if changeHead {
		require.NotEqual(t, f.base, targetHead)
		receipt := gitHandoffWaitForState(t, ctx, f.target, status, protocol.WorkspaceGitHandoffFailed)
		require.Equal(t, localreview.ErrGitHandoffBase.Error(), receipt.Error)
		require.Empty(t, receipt.IsolatedRef)
		require.Equal(t, targetHead, worktreeTestGit(t, f.targetPath, "rev-parse", "HEAD"))
		gitHandoffNoPublication(t, f)
		gitHandoffNoStages(t, f.staging)
		t.Log("target HEAD changed during delivery; transport staged the remaining bytes, and publication failed without creating a ref")
		return
	}
	receipt := gitHandoffWaitForState(t, ctx, f.target, status, protocol.WorkspaceGitHandoffPublished)
	require.Nil(t, receipt.Progress)
	require.Equal(t, f.selected, worktreeTestGit(t, f.targetPath, "rev-parse", receipt.IsolatedRef))
	gitHandoffNoStages(t, f.staging)
}

func TestWorkspaceGitHandoffReceiptsRejectTamperingAndInvalidGit(t *testing.T) {
	for _, tc := range []struct {
		name        string
		wrongHash   bool
		targetError string
	}{
		{"transport digest mismatch", true, errWorkspaceGitHandoffContent.Error()},
		{"valid transport receipt for invalid Git bundle", false, localreview.ErrGitHandoffArtifact.Error()},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := makeGitHandoffRuntimeFixture(t)
			ctx, stop := context.WithTimeout(t.Context(), 15*time.Second)
			defer stop()
			data := []byte("the transfer can verify these bytes but Git must reject them")
			manifest := workspacetransfer.Manifest{Size: int64(len(data)), SHA256: sha256.Sum256(data)}
			sender, offer, err := workspacetransfer.NewOffer(ctx, webrtc.Configuration{})
			require.NoError(t, err)
			defer sender.Close()
			signal := *f.targetCommand.WorkspaceGitHandoff
			signal.Size, signal.SDP = &manifest.Size, &protocol.MirrorSessionDescription{Type: "offer", SDP: offer.SDP}
			receiverHash := manifest.SHA256
			if tc.wrongHash {
				receiverHash[0] ^= 1
			}
			signal.SHA256 = hex.EncodeToString(receiverHash[:])
			command := f.targetCommand
			command.WorkspaceGitHandoff = &signal
			answer := gitHandoffRequireResponse(t, f.target.runRemoteReview(ctx, command))
			status := gitHandoffFollowup(command, protocol.WorkspaceGitHandoffTargetStatus, answer.SessionID)

			require.NoError(t, sender.ApplyAnswer(ctx, webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: answer.SDP.SDP}))
			err = sender.Send(ctx, workspacetransfer.Source{Manifest: manifest, Reader: bytes.NewReader(data)})
			if tc.wrongHash {
				require.Error(t, err)
			} else {
				require.NoError(t, err, "transport must acknowledge verified staging")
			}

			receipt := gitHandoffWaitForState(t, ctx, f.target, status, protocol.WorkspaceGitHandoffFailed)
			require.Equal(t, tc.targetError, receipt.Error)
			require.Empty(t, receipt.IsolatedRef)
			gitHandoffNoPublication(t, f)
			gitHandoffNoStages(t, f.staging)
			t.Logf("terminal target state=%s isolated_ref=%q verification=%q", receipt.State, receipt.IsolatedRef, receipt.Error)
		})
	}
}

func TestWorkspaceGitHandoffCancelRemovesBothUnstartedEndpointStages(t *testing.T) {
	f := makeGitHandoffRuntimeFixture(t)
	ctx, stop := context.WithTimeout(t.Context(), 15*time.Second)
	defer stop()
	offer := gitHandoffRequireResponse(t, f.source.runRemoteReview(ctx, f.sourceCommand))
	answer := gitHandoffRequireResponse(t, f.target.runRemoteReview(ctx, gitHandoffTargetOffer(f.targetCommand, offer)))
	entries, err := os.ReadDir(f.staging)
	require.NoError(t, err)
	require.Len(t, entries, 2, "one private directory per endpoint")

	for _, stop := range []struct {
		daemon  *Daemon
		command protocol.LocalReviewCommand
	}{
		{f.target, gitHandoffFollowup(f.targetCommand, protocol.WorkspaceGitHandoffTargetCancel, answer.SessionID)},
		{f.source, gitHandoffFollowup(f.sourceCommand, protocol.WorkspaceGitHandoffSourceCancel, offer.SessionID)},
	} {
		canceled := gitHandoffRequireResponse(t, stop.daemon.runRemoteReview(ctx, stop.command))
		require.Equal(t, protocol.WorkspaceGitHandoffCanceled, canceled.State)
		require.Empty(t, canceled.IsolatedRef)
	}
	gitHandoffNoPublication(t, f)
	gitHandoffNoStages(t, f.staging)
}

func TestWorkspaceGitHandoffCancelWhileTURNCloses(t *testing.T) {
	_, mixedICE, _, _ := workspaceSilentTURN(t)
	f := makeGitHandoffRuntimeFixture(t)
	f.sourceCommand.WorkspaceGitHandoff.ICE = &mixedICE
	f.targetCommand.WorkspaceGitHandoff.ICE = &mixedICE
	offer := gitHandoffRequireResponse(t, f.source.runRemoteReview(t.Context(), f.sourceCommand))
	answer := gitHandoffRequireResponse(t, f.target.runRemoteReview(t.Context(), gitHandoffTargetOffer(f.targetCommand, offer)))
	stages, err := os.ReadDir(f.staging)
	require.NoError(t, err)
	require.Len(t, stages, 2)
	for _, daemon := range []*Daemon{f.source, f.target} {
		t.Cleanup(func() {
			require.Eventually(t, func() bool {
				daemon.workspaceGitHandoffs.mu.Lock()
				defer daemon.workspaceGitHandoffs.mu.Unlock()
				return daemon.workspaceGitHandoffs.active == 0
			}, 12*time.Second, 25*time.Millisecond)
		})
	}

	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	start := time.Now()
	for _, endpoint := range []struct {
		daemon  *Daemon
		command protocol.LocalReviewCommand
	}{
		{f.source, gitHandoffFollowup(f.sourceCommand, protocol.WorkspaceGitHandoffSourceCancel, offer.SessionID)},
		{f.target, gitHandoffFollowup(f.targetCommand, protocol.WorkspaceGitHandoffTargetCancel, answer.SessionID)},
	} {
		result := gitHandoffRequireResponse(t, endpoint.daemon.runRemoteReview(ctx, endpoint.command))
		require.Equal(t, protocol.WorkspaceGitHandoffCanceled, result.State)
		require.Empty(t, result.IsolatedRef)
		endpoint.daemon.workspaceGitHandoffs.mu.Lock()
		active := endpoint.daemon.workspaceGitHandoffs.active
		endpoint.daemon.workspaceGitHandoffs.mu.Unlock()
		require.Equal(t, 1, active, "closing peer must retain its transport capacity")
	}
	t.Logf("both Git handoff endpoints acknowledged cancellation in %s", time.Since(start))
	gitHandoffNoPublication(t, f)
	gitHandoffNoStages(t, f.staging)
}

func TestWorkspaceGitHandoffCleansBundleAfterMidTransferProcessExit(t *testing.T) {
	systemTemp, windowsTemp := os.Getenv("TMPDIR"), os.Getenv("TMP")
	f := makeGitHandoffRuntimeFixture(t)
	t.Setenv("TMPDIR", systemTemp)
	t.Setenv("TMP", windowsTemp)
	runtime, relay := workspaceTransferTestRuntime(t, "rt-leader", "mid-git-handoff-target")
	ctx, stop := context.WithTimeout(t.Context(), 20*time.Second)
	defer stop()
	target := f.targetCommand
	target.WorkspaceID, target.RuntimeID = "ws-leader", "rt-leader"
	before := dirtyGitHandoffCheckout(t, f.targetPath)
	content := bytes.Repeat([]byte("partial Git bundle"), 8<<10)
	manifest := workspacetransfer.Manifest{Size: int64(len(content)), SHA256: sha256.Sum256(content)}
	sender, offer, err := workspacetransfer.NewOffer(ctx, webrtc.Configuration{})
	require.NoError(t, err)
	defer sender.Close()
	answer := gitHandoffRequireResponse(t, relay(gitHandoffTargetOffer(target, &protocol.WorkspaceGitHandoffResult{
		Size: &manifest.Size, SHA256: hex.EncodeToString(manifest.SHA256[:]), SDP: &protocol.MirrorSessionDescription{Type: "offer", SDP: offer.SDP},
	})))
	require.NoError(t, sender.ApplyAnswer(ctx, webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: answer.SDP.SDP}))
	rest, release := io.Pipe()
	defer rest.Close()
	defer release.Close()
	sent := make(chan error, 1)
	go func() {
		sent <- sender.Send(ctx, workspacetransfer.Source{Manifest: manifest, Reader: io.MultiReader(bytes.NewReader(content[:64<<10]), rest)})
	}()
	status := gitHandoffFollowup(target, protocol.WorkspaceGitHandoffTargetStatus, answer.SessionID)
	require.Eventually(t, func() bool {
		result := relay(status).WorkspaceGitHandoff
		return result != nil && result.State == protocol.WorkspaceGitHandoffReceiving && result.Progress != nil && result.Progress.ReceivedBytes == 64<<10
	}, 5*time.Second, 25*time.Millisecond)
	privateStage := workspaceGitHandoffTestStageRoot(runtime)
	stages, err := os.ReadDir(privateStage)
	require.NoError(t, err)
	require.Len(t, stages, 1)
	stagedFiles, err := os.ReadDir(filepath.Join(privateStage, stages[0].Name()))
	require.NoError(t, err)
	require.Len(t, stagedFiles, 1)
	stagedBundle, err := stagedFiles[0].Info()
	require.NoError(t, err)
	require.Equal(t, int64(64<<10), stagedBundle.Size())
	other := filepath.Join(privateStage, "unrelated")
	require.NoError(t, os.WriteFile(other, []byte("keep"), 0o600))
	restartWorkspaceTransferTestRuntime(t, runtime)
	require.NoDirExists(t, filepath.Join(privateStage, stages[0].Name()))
	require.FileExists(t, other)
	wrong := status
	wrong.ActorID = "another-actor"
	require.Equal(t, errWorkspaceGitHandoffSession.Error(), relay(wrong).Error)
	result := gitHandoffRequireResponse(t, relay(status))
	require.Equal(t, protocol.WorkspaceGitHandoffFailed, result.State)
	require.Empty(t, result.IsolatedRef)
	require.Nil(t, result.Progress)
	require.Equal(t, result, gitHandoffRequireResponse(t, relay(status)))
	gitHandoffNoPublication(t, f)
	require.Equal(t, before, readGitHandoffCheckout(t, f.targetPath))
	require.NoError(t, release.CloseWithError(context.Canceled))
	select {
	case err := <-sent:
		require.Error(t, err)
	case <-ctx.Done():
		t.Fatal("source stayed active after target loss")
	}
}

func TestWorkspaceGitHandoffReclaimsSourceExportAfterProcessExit(t *testing.T) {
	systemTemp, windowsTemp := os.Getenv("TMPDIR"), os.Getenv("TMP")
	f := makeGitHandoffRuntimeFixture(t)
	t.Setenv("TMPDIR", systemTemp)
	t.Setenv("TMP", windowsTemp)
	runtime, relay := workspaceTransferTestRuntime(t, "rt-leader", "stopped-git-handoff-source")
	source := f.sourceCommand
	source.WorkspaceID, source.RuntimeID = "ws-leader", "rt-leader"
	offer := gitHandoffRequireResponse(t, relay(source))
	require.Equal(t, protocol.WorkspaceGitHandoffOffered, offer.State)
	privateStage := workspaceGitHandoffTestStageRoot(runtime)
	stages, err := os.ReadDir(privateStage)
	require.NoError(t, err)
	require.Len(t, stages, 1)
	files, err := os.ReadDir(filepath.Join(privateStage, stages[0].Name()))
	require.NoError(t, err)
	require.Len(t, files, 1)
	info, err := files[0].Info()
	require.NoError(t, err)
	require.Equal(t, *offer.Size, info.Size())
	restartWorkspaceTransferTestRuntime(t, runtime)
	gitHandoffNoStages(t, privateStage)
	require.Equal(t, f.later, worktreeTestGit(t, f.sourcePath, "rev-parse", "HEAD"))
}

func workspaceGitHandoffTestStageRoot(runtime *Daemon) string {
	bootstrap := runtime.environmentProcess.bootstrap
	return filepath.Join(filepath.Dir(runtimeproc.RecordPath(bootstrap.Root, bootstrap.Identity.Scope)), workspaceGitHandoffStagingDir)
}

func TestWorkspaceGitHandoffRoutesThroughTwoManagedChildren(t *testing.T) {
	systemTemp, windowsTemp := os.Getenv("TMPDIR"), os.Getenv("TMP")
	f := makeGitHandoffRuntimeFixture(t)
	t.Setenv("TMPDIR", systemTemp)
	t.Setenv("TMP", windowsTemp)
	sourceRelay := workspaceDownloadTestRelay(t)
	source := f.sourceCommand
	source.WorkspaceID, source.RuntimeID = "ws-leader", "rt-leader"
	source.WorkspaceGitHandoff.ClaimantInstance = protocol.LocalReviewInstance(strings.Repeat("A", 26))
	source.WorkspaceGitHandoff.RequireClaimantInstance = true
	offer := gitHandoffRequireResponse(t, sourceRelay(source))
	instance, valid := protocol.ParseWorkspaceGitHandoffSession(offer.SessionID)
	require.True(t, valid)
	require.Equal(t, source.WorkspaceGitHandoff.ClaimantInstance, instance)
	require.Equal(t, protocol.WorkspaceGitHandoffOffered, offer.State)
	require.Equal(t, "offer", offer.SDP.Type)

	targetRuntime, targetRelay := workspaceTransferTestRuntime(t, "rt-leader", "owned-transfer-daemon")
	target := f.targetCommand
	target.WorkspaceID, target.RuntimeID = "ws-leader", "rt-leader"
	target.WorkspaceGitHandoff.ClaimantInstance = protocol.LocalReviewInstance(strings.Repeat("B", 26))
	target.WorkspaceGitHandoff.RequireClaimantInstance = true
	before := dirtyGitHandoffCheckout(t, f.targetPath)
	answer := gitHandoffRequireResponse(t, targetRelay(gitHandoffTargetOffer(target, offer)))
	require.Equal(t, protocol.WorkspaceGitHandoffReceiving, answer.State)
	instance, valid = protocol.ParseWorkspaceGitHandoffSession(answer.SessionID)
	require.True(t, valid)
	require.Equal(t, target.WorkspaceGitHandoff.ClaimantInstance, instance)
	lookup := gitHandoffFollowup(target, protocol.WorkspaceGitHandoffTargetStatus, answer.SessionID)
	lookup.WorkspaceGitHandoff.RecoverReceiptOnly = true
	unproven := targetRelay(lookup)
	require.Equal(t, errWorkspaceGitHandoffSession.Error(), unproven.Error)
	require.Nil(t, unproven.WorkspaceGitHandoff)
	sourceAnswer := gitHandoffFollowup(source, protocol.WorkspaceGitHandoffSourceAnswer, offer.SessionID)
	sourceAnswer.WorkspaceGitHandoff.SDP = answer.SDP
	require.Equal(t, protocol.WorkspaceGitHandoffSending, gitHandoffRequireResponse(t, sourceRelay(sourceAnswer)).State)

	ctx, stop := context.WithTimeout(t.Context(), 15*time.Second)
	defer stop()
	targetStatus := gitHandoffFollowup(target, protocol.WorkspaceGitHandoffTargetStatus, answer.SessionID)
	sourceStatus := gitHandoffFollowup(source, protocol.WorkspaceGitHandoffSourceStatus, offer.SessionID)
	published := gitHandoffWaitForReceipt(t, ctx, func() protocol.LocalReviewResult { return targetRelay(targetStatus) }, protocol.WorkspaceGitHandoffPublished)
	staged := gitHandoffWaitForReceipt(t, ctx, func() protocol.LocalReviewResult { return sourceRelay(sourceStatus) }, protocol.WorkspaceGitHandoffStaged)
	require.Empty(t, staged.IsolatedRef)
	require.Equal(t, "refs/multica/handoffs/"+target.WorkspaceGitHandoff.TransferID, published.IsolatedRef)
	require.Equal(t, f.selected, worktreeTestGit(t, f.targetPath, "rev-parse", published.IsolatedRef))
	require.Equal(t, before, readGitHandoffCheckout(t, f.targetPath))
	restartWorkspaceTransferTestRuntime(t, targetRuntime)
	recovered := gitHandoffRequireResponse(t, targetRelay(lookup))
	require.Equal(t, published, recovered)
	wrong := targetStatus
	wrong.ActorID = "another-actor"
	require.NotEmpty(t, targetRelay(wrong).Error)
	// Recreate the disk state of a process lost after publishing the ref but
	// before writing the terminal receipt. The old receiver is already gone.
	bootstrap := targetRuntime.environmentProcess.bootstrap
	journal := filepath.Join(filepath.Dir(runtimeproc.RecordPath(bootstrap.Root, bootstrap.Identity.Scope)), "handoff-receipts")
	selection := targetStatus.WorkspaceGitHandoff.WorkspaceGitHandoffSelection
	binding := workspaceReviewPeerScope{workspace: target.WorkspaceID, runtime: target.RuntimeID,
		actor: target.ActorID, task: target.TaskID, resource: target.ProjectResourceID, path: target.Path, root: target.DirectoryRoot, kind: target.Scope}
	receiptPath := filepath.Join(journal, (workspaceGitHandoffScope{binding: binding, selection: selection}).receiptName(answer.SessionID))
	require.NoError(t, os.Remove(receiptPath))
	require.NotEmpty(t, targetRelay(wrong).Error)
	fromPublication := gitHandoffRequireResponse(t, targetRelay(lookup))
	require.Equal(t, published, fromPublication)
	require.Equal(t, before, readGitHandoffCheckout(t, f.targetPath))
	_, err := os.Stat(receiptPath)
	require.ErrorIs(t, err, os.ErrNotExist)

	worktreeTestGit(t, f.targetPath, "update-ref", published.IsolatedRef, f.base)
	worktreeTestGit(t, f.targetPath, "update-ref", "-m", "unrelated ref update", published.IsolatedRef, f.selected)
	result := targetRelay(targetStatus)
	require.Equal(t, errWorkspaceGitHandoffSession.Error(), result.Error)
	require.Nil(t, result.WorkspaceGitHandoff, "an exact commit alone cannot prove publication by this session")
	worktreeTestGit(t, f.targetPath, "update-ref", "-d", published.IsolatedRef)
	result = targetRelay(targetStatus)
	require.Equal(t, errWorkspaceGitHandoffSession.Error(), result.Error)
	require.Nil(t, result.WorkspaceGitHandoff, "a publication intent alone cannot prove that the ref was committed")
	t.Logf("independent environment children: source_session=%s target_session=%s sha256=%s selected=%s isolated_ref=%s",
		offer.SessionID, answer.SessionID, offer.SHA256, f.selected, published.IsolatedRef)
}
