//go:build darwin && cgo && nativeintegration

package capture

import (
	"context"
	"encoding/hex"
	"fmt"
	"math/rand/v2"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/daemon/localreview"
	"github.com/multica-ai/multica/server/internal/workspacereviewpeer"
	"github.com/stretchr/testify/require"
)

func TestVideoToolboxMirrorDuringFileAndGitTransfers(t *testing.T) {
	testMirrorMetadataDuringTransfers(t, "")
}

func TestManagedWorkspaceMetadataDuringFileAndGitTransfers(t *testing.T) {
	executable := os.Getenv("MULTICA_TEST_MANAGED_REVIEW_BINARY")
	if executable == "" {
		t.Skip("set MULTICA_TEST_MANAGED_REVIEW_BINARY to a current dev/unknown Multica build")
	}
	testMirrorMetadataDuringTransfers(t, executable)
}

func testMirrorMetadataDuringTransfers(t *testing.T, executable string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 40*time.Second)
	defer cancel()
	request, artifact := makeMirrorGitFixture(t, ctx)
	bundle, err := os.ReadFile(artifact.Path)
	require.NoError(t, err)
	ice, wire, bottleneck := newConstrainedMirrorTURN(t)
	var metadata *workspacereviewpeer.Client
	if executable == "" {
		metadata = openMirrorMetadataFixture(t, ctx, ice, request)
	} else {
		metadata = openManagedMirrorReview(t, ctx, executable, ice, request.Repository.Root)
	}
	idle := sampleMirrorMetadata(ctx, metadata, request.Selection.BaseOID)
	require.NoError(t, idle.err)
	idle.report(t, "idle")
	fixture := openNativeMirrorFixture(t, ctx, ice)
	fileTransfer := startMirrorFixtureTransfer(t, ctx, ice)
	gitTransfer := startMirrorFixturePayload(t, ctx, ice, bundle)
	require.Eventually(t, func() bool {
		return fileTransfer.staged.bytes.Load() >= 256<<10 && gitTransfer.staged.bytes.Load() >= 256<<10
	}, 5*time.Second, 5*time.Millisecond)
	fileBefore, gitBefore := fileTransfer.staged.bytes.Load(), gitTransfer.staged.bytes.Load()
	rxBefore, txBefore := wire.received.Load(), wire.sent.Load()
	metadataSample := make(chan mirrorMetadataMeasurements, 1)
	go func() { metadataSample <- sampleMirrorMetadata(ctx, metadata, request.Selection.BaseOID) }()
	measureNativeMirrorFrames(t, ctx, fixture, 105)
	mediaEnd := time.Now()
	loaded := waitIdleMirror(t, ctx, metadataSample, "workspace metadata measurements")
	require.NoError(t, loaded.err)
	require.False(t, loaded.finished.After(mediaEnd), "metadata sample must finish during the media observation")
	loaded.report(t, "shared")
	fileAfter, gitAfter := fileTransfer.staged.bytes.Load(), gitTransfer.staged.bytes.Load()
	fileDelta, gitDelta := fileAfter-fileBefore, gitAfter-gitBefore
	require.Greater(t, fileDelta, int64(128<<10))
	require.Greater(t, gitDelta, int64(128<<10))
	require.Greater(t, fileDelta+gitDelta, int64(2<<20))
	require.Less(t, fileAfter, fileTransfer.manifest.Size)
	require.Less(t, gitAfter, gitTransfer.manifest.Size)
	rx, tx := wire.received.Load()-rxBefore, wire.sent.Load()-txBefore
	require.Greater(t, min(rx, tx), uint64(fileDelta+gitDelta))
	require.Zero(t, bottleneck.errors.Load())
	selected := fixture.runtime.PeerNetworkObservation(fixture.grant.ViewerID)
	require.True(t, selected.Available)
	require.NotNil(t, selected.SelectedPair)
	require.Equal(t, "relay", selected.SelectedPair.Local.CandidateType)
	require.Equal(t, "relay", selected.SelectedPair.Remote.CandidateType)
	t.Logf("shared egress file=%d Git=%d TURN UDP bytes=%d/%d peak queue=%s drops=%d", fileDelta, gitDelta, rx, tx,
		time.Duration(bottleneck.waitNS.Load()), bottleneck.dropped.Load())

	fileTransfer.verify(t, ctx)
	gitTransfer.verify(t, ctx)
	ref, err := localreview.ImportGitHandoff(ctx, request, localreview.GitHandoffArtifact{
		Path: gitTransfer.staged.Name(), Size: gitTransfer.manifest.Size, SHA256: hex.EncodeToString(gitTransfer.manifest.SHA256[:]),
	})
	require.NoError(t, err)
	require.Equal(t, request.Selection.HeadOID, mirrorFixtureGit(t, ctx, request.Repository.Root, "rev-parse", ref))
	require.Equal(t, request.Selection.BaseOID, mirrorFixtureGit(t, ctx, request.Repository.Root, "rev-parse", "HEAD"))
	require.Empty(t, mirrorFixtureGit(t, ctx, request.Repository.Root, "status", "--porcelain"))
	if executable != "" {
		verifyManagedMirrorDirectoryRevision(t, ctx, metadata, request.Repository.Root)
	}
}

func makeMirrorGitFixture(t *testing.T, ctx context.Context) (localreview.GitHandoffRequest, localreview.GitHandoffArtifact) {
	t.Helper()
	const origin = "https://git.example.test/mirror-fixture.git"
	source, target := t.TempDir(), t.TempDir()
	mirrorFixtureGit(t, ctx, source, "init", "-b", "main", "--template=")
	mirrorFixtureGit(t, ctx, source, "remote", "add", "origin", origin)
	browse := filepath.Join(source, "browse")
	require.NoError(t, os.Mkdir(browse, 0o700))
	for entry := range mirrorMetadataEntries {
		require.NoError(t, os.WriteFile(filepath.Join(browse, fmt.Sprintf("entry-%02d.txt", entry)), []byte("fixture file body"), 0o600))
	}
	mirrorFixtureGit(t, ctx, source, "add", "browse")
	mirrorFixtureGit(t, ctx, source, "commit", "-m", "base")
	base := mirrorFixtureGit(t, ctx, source, "rev-parse", "HEAD")
	mirrorFixtureGit(t, ctx, target, "clone", "--no-local", "--", source, ".")
	mirrorFixtureGit(t, ctx, target, "remote", "set-url", "origin", origin)
	data := make([]byte, 6<<20)
	random := rand.NewChaCha8([32]byte{17})
	_, err := random.Read(data)
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(filepath.Join(source, "fixture.bin"), data, 0o600))
	mirrorFixtureGit(t, ctx, source, "add", "fixture.bin")
	mirrorFixtureGit(t, ctx, source, "commit", "-m", "selected fixture")
	head := mirrorFixtureGit(t, ctx, source, "rev-parse", "HEAD")
	request := localreview.GitHandoffRequest{
		Repository: localreview.GitHandoffRepository{Root: source, ProjectID: "fixture-project", RepositoryID: "fixture-repo",
			MatchesOrigin: func(value string) bool { return value == origin }},
		Selection: localreview.GitHandoffSelection{ID: "shared-turn", ProjectID: "fixture-project", RepositoryID: "fixture-repo", BaseOID: base, HeadOID: head},
	}
	artifact, err := localreview.ExportGitHandoff(ctx, request, t.TempDir())
	require.NoError(t, err)
	request.Repository.Root = target
	return request, artifact
}

func mirrorFixtureGit(t *testing.T, ctx context.Context, root string, args ...string) string {
	t.Helper()
	options := []string{"-C", root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "core.hooksPath=" + os.DevNull}
	output, err := exec.CommandContext(ctx, "git", append(options, args...)...).CombinedOutput()
	require.NoError(t, err, "%s", output)
	return strings.TrimSpace(string(output))
}
