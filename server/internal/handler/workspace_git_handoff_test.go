package handler

import (
	"encoding/hex"
	"encoding/json"
	"math/rand/v2"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/multica-ai/multica/server/internal/daemon/localreview"
	"github.com/multica-ai/multica/server/internal/mirror"
	"github.com/multica-ai/multica/server/internal/testutil"
	"github.com/multica-ai/multica/server/internal/workspacetransfer"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/stretchr/testify/require"
)

func TestWorkspaceGitHandoffHTTPPersistsOnlyExactPionPublication(t *testing.T) {
	verifyWorkspaceGitHandoffHTTPPublication(t, false, "")
}

func TestWorkspaceGitHandoffHTTPPublicationAcrossRedisReplicas(t *testing.T) {
	verifyWorkspaceGitHandoffHTTPPublication(t, true, "")
}

func addHandoffWindowCapability(t *testing.T, runtime string) {
	t.Helper()
	dbfx.Exec(t, "UPDATE agent_runtime SET metadata=jsonb_set(metadata, '{capabilities}', (metadata->'capabilities') || jsonb_build_array($2::text)) WHERE id=$1",
		runtime, protocol.DaemonCapabilityWorkspaceHandoffWindowV1)
}

func TestWorkspaceGitHandoffHTTPUsesDeploymentTURNPolicy(t *testing.T) {
	for _, policy := range []string{mirror.NetworkTransportPolicyAll, mirror.NetworkTransportPolicyRelay} {
		t.Run(policy, func(t *testing.T) { verifyWorkspaceGitHandoffHTTPPublication(t, false, policy) })
	}
	t.Run("unavailable", func(t *testing.T) {
		f := newWorkspaceGitHandoffHTTPFixture(t)
		f.setupCheckouts([]byte("selected Git payload"))
		f.handler.cfg.MirrorICE = mirror.ICEPlan{TransportPolicy: mirror.NetworkTransportPolicyRelay}
		response := f.callGit(http.MethodPost, "", f.gitInput)
		require.Equal(t, http.StatusConflict, response.Code)
		require.Contains(t, response.Body.String(), `"workspace_git_handoff_relay_unavailable"`)
		f.requireNoPendingHandoffProbe(f.source)
		f.requireNoPendingHandoffProbe(f.destination)
	})
}

func verifyWorkspaceGitHandoffHTTPPublication(t *testing.T, replicated bool, policy string) {
	t.Helper()
	f := newWorkspaceGitHandoffHTTPFixture(t)
	for _, side := range []workspaceHandoffTestSide{f.source, f.destination} {
		dbfx.Exec(t, "UPDATE agent_runtime SET last_seen_at = now() - interval '1 minute' WHERE id = $1", side.runtime)
		dbfx.Runtime(t, "newer alias without Git handoff", testutil.Cols{
			"daemon_id": side.host, "runtime_mode": "local", "provider": "pi",
		})
	}
	wire := configureHandoffTURN(t, f.handler, policy)
	addHandoffWindowCapability(t, f.source.runtime)
	windowed := !replicated
	payloadSize := 512 << 10
	if windowed {
		addHandoffWindowCapability(t, f.destination.runtime)
		payloadSize = 3 << 20
	}
	if replicated {
		f.replica = workspaceHandoffTestHandler()
		enableWorkspaceRelayAcrossRedis(t, f.handler, f.replica)
	}
	sourceToken, targetToken := "", ""
	if replicated || policy == mirror.NetworkTransportPolicyRelay {
		for _, side := range []workspaceHandoffTestSide{f.source, f.destination} {
			dbfx.Exec(t, "UPDATE agent_runtime SET metadata=jsonb_set(metadata, '{capabilities}', (metadata->'capabilities') || to_jsonb($2::text)) WHERE id=$1",
				side.runtime, protocol.DaemonCapabilityWorkspaceGitHandoffAffinityV1)
		}
		sourceToken, targetToken = strings.Repeat("A", 26), strings.Repeat("B", 26)
	}
	payload := make([]byte, payloadSize)
	_, err := rand.NewChaCha8([32]byte{1}).Read(payload)
	require.NoError(t, err)
	f.setupCheckouts(payload)
	sourceRefs := gitHandoffTestRun(t, f.source.path, "for-each-ref")
	targetHead := gitHandoffTestRun(t, f.destination.path, "rev-parse", "HEAD")
	targetBranch := gitHandoffTestRun(t, f.destination.path, "symbolic-ref", "HEAD")
	targetIndex, err := os.ReadFile(filepath.Join(f.destination.path, ".git", "index"))
	require.NoError(t, err)
	post := f.asyncGit(http.MethodPost, "", f.gitInput)
	sourceCommand := f.claimAs(f.source, protocol.WorkspaceGitHandoffSourceOffer, sourceToken)
	require.Equal(t, protocol.LocalReviewInstance(sourceToken), sourceCommand.WorkspaceGitHandoff.ClaimantInstance)
	require.Equal(t, workspaceHandoffStarting, f.row().State)
	f.expectGit(f.callGit(http.MethodPost, "", f.gitInput), http.StatusAccepted, workspaceHandoffStarting)
	require.Equal(t, f.source.project, sourceCommand.WorkspaceGitHandoff.ProjectID)
	require.Equal(t, f.gitInput.Source.RepositoryResourceID, sourceCommand.WorkspaceGitHandoff.RepositoryID)
	require.Equal(t, workspaceGitHandoffTestSSHAlias, sourceCommand.WorkspaceGitHandoff.RepoURL)
	require.NotNil(t, sourceCommand.WorkspaceGitHandoff.ICE)
	require.Equal(t, windowed, sourceCommand.WorkspaceGitHandoff.Windowed)

	artifact, err := localreview.ExportGitHandoff(f.ctx, f.localHandoff(sourceCommand), t.TempDir())
	require.NoError(t, err)
	require.GreaterOrEqual(t, artifact.Size, int64(len(payload)))
	sourceFile, err := os.Open(artifact.Path)
	require.NoError(t, err)
	defer sourceFile.Close()
	manifest := workspacetransfer.Manifest{Size: artifact.Size}
	_, err = hex.Decode(manifest.SHA256[:], []byte(artifact.SHA256))
	require.NoError(t, err)
	sender, sourceSDP, err := workspacetransfer.NewOffer(f.ctx, mirror.ICEConfigFromProtocol(*sourceCommand.WorkspaceGitHandoff.ICE).Pion())
	require.NoError(t, err)
	defer sender.Close()
	sourceSession := protocol.WorkspaceGitHandoffSessionID(protocol.LocalReviewInstance(sourceToken), uuid.New())
	offer := gitHandoffFixtureReceipt(protocol.WorkspaceGitHandoffOffered, sourceSession)
	offer.SDP, offer.Size, offer.SHA256 = gitHandoffFixtureSDP("offer", sourceSDP.SDP), &artifact.Size, artifact.SHA256
	offer.Windowed = windowed
	f.report(f.source, sourceCommand, protocol.LocalReviewResult{WorkspaceGitHandoff: offer})

	targetCommand := f.claimAs(f.destination, protocol.WorkspaceGitHandoffTargetOffer, targetToken)
	targetSignal := targetCommand.WorkspaceGitHandoff
	require.Equal(t, protocol.LocalReviewInstance(targetToken), targetSignal.ClaimantInstance)
	require.Equal(t, f.destination.project, targetSignal.ProjectID)
	require.Equal(t, f.gitInput.Destination.RepositoryResourceID, targetSignal.RepositoryID)
	require.Equal(t, workspaceGitHandoffTestRemote, targetSignal.RepoURL)
	require.Equal(t, sourceSDP.SDP, targetSignal.SDP.SDP)
	require.Equal(t, artifact.Size, *targetSignal.Size)
	require.Equal(t, artifact.SHA256, targetSignal.SHA256)
	require.Equal(t, windowed, targetSignal.Windowed)
	require.Equal(t, sourceCommand.WorkspaceGitHandoff.ICE, targetSignal.ICE)
	if wire != nil {
		require.Equal(t, f.handler.cfg.MirrorICE.Protocol(), *targetSignal.ICE)
	}
	receiver, targetSDP, err := workspacetransfer.NewAnswer(f.ctx, mirror.ICEConfigFromProtocol(*targetSignal.ICE).Pion(), sourceSDP)
	require.NoError(t, err)
	defer receiver.Close()
	targetSession := protocol.WorkspaceGitHandoffSessionID(protocol.LocalReviewInstance(targetToken), uuid.New())
	answer := gitHandoffFixtureReceipt(protocol.WorkspaceGitHandoffReceiving, targetSession)
	answer.SDP = gitHandoffFixtureSDP("answer", targetSDP.SDP)
	answer.Windowed = windowed
	f.report(f.destination, targetCommand, protocol.LocalReviewResult{WorkspaceGitHandoff: answer})

	answerCommand := f.claimAs(f.source, protocol.WorkspaceGitHandoffSourceAnswer, sourceToken)
	require.Equal(t, sourceSession, answerCommand.WorkspaceGitHandoff.SessionID)
	require.Equal(t, targetSDP.SDP, answerCommand.WorkspaceGitHandoff.SDP.SDP)
	row := f.row()
	require.Equal(t, workspaceHandoffReceiving, row.State)
	require.Equal(t, sourceSession, row.SourceSession)
	require.Equal(t, targetSession, row.DestinationSession)
	f.report(f.source, answerCommand, protocol.LocalReviewResult{WorkspaceGitHandoff: gitHandoffFixtureReceipt(protocol.WorkspaceGitHandoffSending, sourceSession)})
	f.expectGit(<-post, http.StatusAccepted, workspaceHandoffReceiving)

	// A receiving receipt cannot claim publication even after signaling.
	dbfx.Exec(t, "UPDATE agent_runtime SET status='offline' WHERE id=$1", f.destination.runtime)
	offline := f.expectGit(f.callGit(http.MethodGet, f.gitPath(), nil), http.StatusAccepted, workspaceHandoffReceiving)
	require.Nil(t, offline.Progress)
	dbfx.Exec(t, "UPDATE agent_runtime SET status='online' WHERE id=$1", f.destination.runtime)
	f.requireNoPendingHandoffProbe(f.destination)
	get := f.asyncGit(http.MethodGet, f.gitPath(), nil)
	status := f.claimAs(f.destination, protocol.WorkspaceGitHandoffTargetStatus, targetToken)
	require.Equal(t, targetSession, status.WorkspaceGitHandoff.SessionID)
	receiving := gitHandoffFixtureReceipt(protocol.WorkspaceGitHandoffReceiving, targetSession)
	receiving.Progress = &protocol.WorkspaceTransferProgress{ReceivedBytes: artifact.Size, TotalBytes: artifact.Size}
	f.report(f.destination, status, protocol.LocalReviewResult{WorkspaceGitHandoff: receiving})
	receivedOnly := f.expectGit(<-get, http.StatusAccepted, workspaceHandoffReceiving)
	require.Equal(t, receiving.Progress, receivedOnly.Progress)
	require.Empty(t, receivedOnly.IsolatedRef)
	if replicated {
		get = f.asyncGit(http.MethodGet, f.gitPath(), nil)
		status = f.claimAs(f.destination, protocol.WorkspaceGitHandoffTargetStatus, targetToken)
		f.report(f.destination, status, protocol.LocalReviewResult{Error: "live peer unavailable"})
		lookup := f.claimAs(f.destination, protocol.WorkspaceGitHandoffTargetStatus, sourceToken)
		require.True(t, lookup.WorkspaceGitHandoff.RecoverReceiptOnly)
		f.report(f.destination, lookup, protocol.LocalReviewResult{Error: "no proven receipt"})
		f.expectGit(<-get, http.StatusAccepted, workspaceHandoffReceiving)
	}

	staged, err := os.CreateTemp(t.TempDir(), "received-*.bundle")
	require.NoError(t, err)
	defer staged.Close()
	received := make(chan error, 1)
	receive, send := receiver.Receive, sender.Send
	if windowed {
		receive, send = receiver.ReceiveWindowed, sender.SendWindowed
	}
	go func() {
		received <- receive(f.ctx, workspacetransfer.Destination{Manifest: manifest, Writer: staged})
	}()
	require.NoError(t, sender.ApplyAnswer(f.ctx, targetSDP))
	require.NoError(t, send(f.ctx, workspacetransfer.Source{Manifest: manifest, Reader: sourceFile}))
	require.NoError(t, <-received)
	verifyHandoffTURNBytes(t, wire, policy, manifest.Size)
	require.NoError(t, staged.Close())

	ref, err := localreview.ImportGitHandoff(f.ctx, f.localHandoff(targetCommand), localreview.GitHandoffArtifact{
		Path: staged.Name(), Size: artifact.Size, SHA256: artifact.SHA256,
	})
	require.NoError(t, err)
	get = f.asyncGit(http.MethodGet, f.gitPath(), nil)
	status = f.claimAs(f.destination, protocol.WorkspaceGitHandoffTargetStatus, targetToken)
	if replicated {
		f.report(f.destination, status, protocol.LocalReviewResult{Error: "live peer unavailable"})
		status = f.claimAs(f.destination, protocol.WorkspaceGitHandoffTargetStatus, sourceToken)
		require.True(t, status.WorkspaceGitHandoff.RecoverReceiptOnly)
	}
	publication := gitHandoffFixtureReceipt(protocol.WorkspaceGitHandoffPublished, targetSession)
	publication.IsolatedRef = ref
	f.report(f.destination, status, protocol.LocalReviewResult{WorkspaceGitHandoff: publication})

	response := <-get
	require.Equal(t, ref, f.expectGit(response, http.StatusOK, workspaceHandoffCopied).IsolatedRef)
	var delivered map[string]json.RawMessage
	require.NoError(t, json.Unmarshal(response.Body.Bytes(), &delivered))
	require.Len(t, delivered, 3)
	require.Equal(t, ref, f.expectGit(f.callGit(http.MethodPost, "", f.gitInput), http.StatusOK, workspaceHandoffCopied).IsolatedRef)
	require.Equal(t, ref, f.expectGit(f.callGit(http.MethodDelete, f.gitPath(), nil), http.StatusOK, workspaceHandoffCopied).IsolatedRef)
	require.Equal(t, f.gitInput.HeadOID, gitHandoffTestRun(t, f.destination.path, "rev-parse", ref))
	require.Equal(t, "selected", gitHandoffTestRun(t, f.destination.path, "show", ref+":file.txt"))
	require.Equal(t, targetHead, gitHandoffTestRun(t, f.destination.path, "rev-parse", "HEAD"))
	require.Equal(t, targetBranch, gitHandoffTestRun(t, f.destination.path, "symbolic-ref", "HEAD"))
	gotIndex, err := os.ReadFile(filepath.Join(f.destination.path, ".git", "index"))
	require.NoError(t, err)
	require.Equal(t, targetIndex, gotIndex)
	working, err := os.ReadFile(filepath.Join(f.destination.path, "file.txt"))
	require.NoError(t, err)
	require.Equal(t, "target dirty", string(working))
	dirty, err := os.ReadFile(filepath.Join(f.destination.path, "untracked"))
	require.NoError(t, err)
	require.Equal(t, "untracked", string(dirty))
	require.Equal(t, sourceRefs, gitHandoffTestRun(t, f.source.path, "for-each-ref"))
	require.Equal(t, workspaceHandoffCopied, f.row().State)
	dbfx.Exec(t, "UPDATE agent_runtime SET status='offline' WHERE id=$1", f.destination.runtime)
	f.handler = workspaceHandoffTestHandler()
	f.http = workspaceGitHandoffTestRouter(f.handler)
	require.Equal(t, ref, f.expectGit(f.callGit(http.MethodGet, f.gitPath(), nil), http.StatusOK, workspaceHandoffCopied).IsolatedRef)
	require.Equal(t, ref, f.expectGit(f.callGit(http.MethodPost, "", f.gitInput), http.StatusOK, workspaceHandoffCopied).IsolatedRef)
	require.Nil(t, f.handler.localReviewRelay.claim(testWorkspaceID, f.destination.runtime).Command)
	clientBytes, daemonBytes := f.clientSignalBytes.Load(), f.daemonSignalBytes.Load()
	require.Positive(t, clientBytes)
	require.Positive(t, daemonBytes)
	require.Less(t, clientBytes+daemonBytes, int64(64<<10), "control messages must remain bounded independently of the bundle")
	t.Logf("verified Git bundle bytes on peer=%d, API client JSON bytes=%d, API daemon JSON bytes=%d", artifact.Size, clientBytes, daemonBytes)

	wrong := f.gitInput
	wrong.HeadOID = gitHandoffTestRun(t, f.source.path, "rev-parse", "HEAD")
	require.Equal(t, http.StatusConflict, f.callGit(http.MethodPost, "", wrong).Code)
	require.Equal(t, http.StatusNotFound, f.call(http.MethodGet, f.gitPath(), nil).Code)
	require.Equal(t, http.StatusNotFound, f.call(http.MethodDelete, f.gitPath(), nil).Code)
	file := workspaceHandoffStart{ID: f.gitInput.ID,
		Source:      workspaceHandoffSource{workspaceHandoffEndpoint: f.source.endpoint(), FileID: uuid.NewString()},
		Destination: workspaceHandoffDestination{workspaceHandoffEndpoint: f.destination.endpoint(), RelativePath: "file.txt"},
	}
	require.Equal(t, http.StatusConflict, f.call(http.MethodPost, "", file).Code)
}
