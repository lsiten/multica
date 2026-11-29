package handler

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/daemon/workspacefiles"
	"github.com/multica-ai/multica/server/internal/mirror"
	"github.com/multica-ai/multica/server/internal/testutil"
	"github.com/multica-ai/multica/server/internal/workspacetransfer"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/stretchr/testify/require"
)

func TestWorkspaceHandoffHTTPPersistsVerifiedPionPublication(t *testing.T) {
	verifyWorkspaceHandoffHTTPPublication(t, false, "")
}

func TestWorkspaceHandoffHTTPPublicationAcrossRedisReplicas(t *testing.T) {
	verifyWorkspaceHandoffHTTPPublication(t, true, "")
}

func TestWorkspaceHandoffHTTPUsesDeploymentTURNPolicy(t *testing.T) {
	for _, policy := range []string{mirror.NetworkTransportPolicyAll, mirror.NetworkTransportPolicyRelay} {
		t.Run(policy, func(t *testing.T) { verifyWorkspaceHandoffHTTPPublication(t, false, policy) })
	}
	t.Run("unavailable", func(t *testing.T) {
		f := newWorkspaceHandoffHTTPFixture(t)
		f.handler.cfg.MirrorICE = mirror.ICEPlan{TransportPolicy: mirror.NetworkTransportPolicyRelay}
		response := f.call(http.MethodPost, "", f.input)
		require.Equal(t, http.StatusConflict, response.Code)
		require.Contains(t, response.Body.String(), `"workspace_handoff_relay_unavailable"`)
		f.requireNoPendingHandoffProbe(f.source)
		f.requireNoPendingHandoffProbe(f.destination)
	})
}

func verifyWorkspaceHandoffHTTPPublication(t *testing.T, replicated bool, policy string) {
	t.Helper()
	if !workspacefiles.SupportsHandoff() {
		t.Skip("platform does not support anchored workspace handoff")
	}
	f := newWorkspaceHandoffHTTPFixture(t)
	wire := configureHandoffTURN(t, f.handler, policy)
	dbfx.Exec(t, "UPDATE agent_runtime SET metadata = '{}' WHERE id = $1", f.source.runtime)
	metadata, err := json.Marshal(map[string][]string{
		"capabilities": {protocol.DaemonCapabilityWorkspaceTransferDownloadV1},
	})
	require.NoError(t, err)
	f.source.runtime = dbfx.Runtime(t, "older transfer sender on registered daemon", testutil.Cols{
		"daemon_id": f.source.host, "runtime_mode": "local", "provider": "pi", "metadata": string(metadata),
		"last_seen_at": testutil.Raw("now() - interval '1 minute'"),
	})
	f.input.Source.RuntimeID = f.source.runtime
	addHandoffWindowCapability(t, f.source.runtime)
	windowed := !replicated
	if windowed {
		addHandoffWindowCapability(t, f.destination.runtime)
	}
	if replicated {
		f.replica = workspaceHandoffTestHandler()
		enableWorkspaceRelayAcrossRedis(t, f.handler, f.replica)
		dbfx.Exec(t, "UPDATE agent_runtime SET metadata=jsonb_set(metadata, '{capabilities}', (metadata->'capabilities') || jsonb_build_array($2::text)) WHERE id=$1",
			f.destination.runtime, protocol.DaemonCapabilityWorkspaceTransferRestartReclaimV1)
	}
	sourceToken, targetToken := "", ""
	if replicated || policy == mirror.NetworkTransportPolicyRelay {
		for _, side := range []workspaceHandoffTestSide{f.source, f.destination} {
			dbfx.Exec(t, "UPDATE agent_runtime SET metadata=jsonb_set(metadata, '{capabilities}', (metadata->'capabilities') || to_jsonb($2::text)) WHERE id=$1",
				side.runtime, protocol.DaemonCapabilityWorkspaceTransferHandoffAffinityV1)
		}
		sourceToken, targetToken = strings.Repeat("A", 26), strings.Repeat("B", 26)
	}
	repeats := 4096
	if windowed {
		repeats = 90_000
	}
	payload := bytes.Repeat([]byte("peer-only-workspace-handoff\x00\xff"), repeats)
	sourcePath := filepath.Join(f.source.path, "source.bin")
	require.NoError(t, os.WriteFile(sourcePath, payload, 0o600))
	source, err := os.Open(sourcePath)
	require.NoError(t, err)
	defer source.Close()
	manifest := workspacetransfer.Manifest{Size: int64(len(payload)), SHA256: sha256.Sum256(payload)}
	post := f.async(http.MethodPost, "", f.input)
	sourceCommand := f.claimAs(f.source, protocol.WorkspaceTransferOffer, sourceToken)
	f.expect(f.call(http.MethodPost, "", f.input), http.StatusAccepted, workspaceHandoffStarting)
	require.Equal(t, f.input.Source.FileID, sourceCommand.FileID)
	require.Equal(t, "source.bin", sourceCommand.RelativePath)
	require.NotNil(t, sourceCommand.WorkspaceTransfer.ICE)
	require.Equal(t, windowed, sourceCommand.WorkspaceTransfer.Windowed)
	sender, offer, err := workspacetransfer.NewOffer(f.ctx, mirror.ICEConfigFromProtocol(*sourceCommand.WorkspaceTransfer.ICE).Pion())
	require.NoError(t, err)
	defer sender.Close()
	sourceOffer := makeWorkspaceHandoffTestOffer(offer.SDP, manifest)
	sourceOffer.Windowed = windowed
	if sourceToken != "" {
		instance := protocol.LocalReviewInstance(sourceToken)
		require.Equal(t, instance, sourceCommand.WorkspaceTransfer.ClaimantInstance)
		sourceOffer.SessionID = protocol.WorkspaceDownloadSessionID(instance, strings.Repeat("a", 48))
	}
	f.report(f.source, sourceCommand, protocol.LocalReviewResult{WorkspaceTransfer: sourceOffer})
	targetCommand := f.claimAs(f.destination, protocol.WorkspaceTransferReceiveOffer, targetToken)
	targetSignal := targetCommand.WorkspaceTransferReceive
	require.Equal(t, f.input.Destination.RelativePath, targetCommand.RelativePath)
	require.Empty(t, targetCommand.FileID)
	require.Equal(t, offer.SDP, targetSignal.SDP.SDP)
	require.Equal(t, manifest.Size, *targetSignal.Size)
	require.Equal(t, hex.EncodeToString(manifest.SHA256[:]), targetSignal.SHA256)
	require.Equal(t, windowed, targetSignal.Windowed)
	require.Equal(t, sourceCommand.WorkspaceTransfer.ICE, targetSignal.ICE)
	if wire != nil {
		require.Equal(t, f.handler.cfg.MirrorICE.Protocol(), *targetSignal.ICE)
	}
	receiver, answer, err := workspacetransfer.NewAnswer(f.ctx, mirror.ICEConfigFromProtocol(*targetSignal.ICE).Pion(), offer)
	require.NoError(t, err)
	defer receiver.Close()
	root, err := os.OpenRoot(f.destination.path)
	require.NoError(t, err)
	defer root.Close()
	stage, err := workspacefiles.OpenHandoffFile(f.ctx,
		workspacefiles.HandoffPath{Root: root, Path: targetCommand.RelativePath},
		workspacefiles.HandoffFileManifest{Bytes: manifest.Size, SHA256: manifest.SHA256})
	require.NoError(t, err)
	defer stage.Close()
	targetAnswer := makeWorkspaceHandoffTestAnswer(answer.SDP)
	targetAnswer.Windowed = windowed
	if targetToken != "" {
		instance := protocol.LocalReviewInstance(targetToken)
		require.Equal(t, instance, targetSignal.ClaimantInstance)
		targetAnswer.SessionID = protocol.WorkspaceDownloadSessionID(instance, strings.Repeat("b", 48))
	}
	f.report(f.destination, targetCommand, protocol.LocalReviewResult{WorkspaceTransferReceive: targetAnswer})
	sourceAnswer := f.claimAs(f.source, protocol.WorkspaceTransferAnswer, sourceToken)
	require.Equal(t, sourceOffer.SessionID, sourceAnswer.WorkspaceTransfer.SessionID)
	require.Equal(t, answer.SDP, sourceAnswer.WorkspaceTransfer.SDP.SDP)
	f.report(f.source, sourceAnswer, protocol.LocalReviewResult{})
	start := f.expect(<-post, http.StatusAccepted, workspaceHandoffReceiving)
	require.NotContains(t, start, "peer-only-workspace-handoff")
	require.NotContains(t, start, sourceOffer.SessionID)
	require.NotContains(t, start, targetAnswer.SessionID)
	require.NotContains(t, start, "sdp")
	f.expect(f.call(http.MethodPost, "", f.input), http.StatusAccepted, workspaceHandoffReceiving)

	received := make(chan error, 1)
	send, receive := sender.Send, receiver.Receive
	if windowed {
		send, receive = sender.SendWindowed, receiver.ReceiveWindowed
	}
	go func() {
		received <- receive(f.ctx, workspacetransfer.Destination{Manifest: manifest, Writer: stage})
	}()
	require.NoError(t, sender.ApplyAnswer(f.ctx, answer))
	require.NoError(t, send(f.ctx, workspacetransfer.Source{Manifest: manifest, Reader: source}))
	require.NoError(t, <-received)
	verifyHandoffTURNBytes(t, wire, policy, manifest.Size)
	path := filepath.Join(f.destination.path, f.input.Destination.RelativePath)
	require.NoFileExists(t, path)
	dbfx.Exec(t, "UPDATE agent_runtime SET status='offline' WHERE id=$1", f.destination.runtime)
	f.expect(f.call(http.MethodGet, f.idPath(), nil), http.StatusAccepted, workspaceHandoffReceiving)
	dbfx.Exec(t, "UPDATE agent_runtime SET status='online' WHERE id=$1", f.destination.runtime)
	f.requireNoPendingHandoffProbe(f.destination)
	status := f.async(http.MethodGet, f.idPath(), nil)
	poll := f.claimAs(f.destination, protocol.WorkspaceTransferReceiveStatus, targetToken)
	require.Equal(t, targetAnswer.SessionID, poll.WorkspaceTransferReceive.SessionID)
	secondStatus := f.async(http.MethodGet, f.idPath(), nil)
	reads := &f.handler.localReviewRelay.handoffStatusReads
	require.Eventually(t, func() bool {
		reads.mu.Lock()
		defer reads.mu.Unlock()
		for _, flight := range reads.flights {
			if flight.waiters == 2 {
				return true
			}
		}
		return false
	}, time.Second, time.Millisecond)
	if targetToken != "" {
		f.report(f.destination, poll, protocol.LocalReviewResult{Error: "live peer unavailable"})
		poll = f.claimAs(f.destination, protocol.WorkspaceTransferReceiveStatus, sourceToken)
		require.True(t, poll.WorkspaceTransferReceive.RecoverReceiptOnly)
		require.Equal(t, replicated, poll.WorkspaceTransferReceive.ReclaimAfterRestart)
	}
	receiving := workspaceHandoffTestReceipt(protocol.WorkspaceTransferReceiving)
	receiving.WorkspaceTransferReceive.SessionID = targetAnswer.SessionID
	f.report(f.destination, poll, receiving)
	f.expect(<-status, http.StatusAccepted, workspaceHandoffReceiving)
	f.expect(<-secondStatus, http.StatusAccepted, workspaceHandoffReceiving)
	_, err = stage.Publish(f.ctx)
	require.NoError(t, err)
	dbfx.Exec(t, "UPDATE agent_runtime SET status='offline' WHERE id=$1", f.source.runtime)
	status = f.async(http.MethodGet, f.idPath(), nil)
	poll = f.claimAs(f.destination, protocol.WorkspaceTransferReceiveStatus, targetToken)
	if targetToken != "" {
		f.report(f.destination, poll, protocol.LocalReviewResult{Error: "live peer unavailable"})
		poll = f.claimAs(f.destination, protocol.WorkspaceTransferReceiveStatus, sourceToken)
		require.True(t, poll.WorkspaceTransferReceive.RecoverReceiptOnly)
		require.Equal(t, replicated, poll.WorkspaceTransferReceive.ReclaimAfterRestart)
	}
	confirmed := workspaceHandoffTestReceipt(protocol.WorkspaceTransferReceivePublished)
	confirmed.WorkspaceTransferReceive.SessionID = targetAnswer.SessionID
	confirmed.Page = []byte(`{"ignored":"peer-only-workspace-handoff"}`)
	f.report(f.destination, poll, confirmed)
	finished := f.expect(<-status, http.StatusOK, workspaceHandoffCopied)
	require.False(t, strings.Contains(finished, "peer-only-workspace-handoff"))
	planted, err := os.ReadFile(path)
	require.NoError(t, err)
	unchanged, err := os.ReadFile(sourcePath)
	require.NoError(t, err)
	require.Equal(t, payload, planted)
	require.Equal(t, payload, unchanged)

	// Use a fresh handler with an empty relay to verify retrieval and replay.
	f.http = workspaceHandoffTestRouter(workspaceHandoffTestHandler())
	f.expect(f.call(http.MethodGet, f.idPath(), nil), http.StatusOK, workspaceHandoffCopied)
	dbfx.Exec(t, "UPDATE agent_runtime SET status='online' WHERE id=$1", f.source.runtime)
	f.expect(f.call(http.MethodPost, "", f.input), http.StatusOK, workspaceHandoffCopied)
	changed := f.input
	changed.Destination.RelativePath = "changed.bin"
	require.Equal(t, http.StatusConflict, f.call(http.MethodPost, "", changed).Code)
	clientBytes, daemonBytes := f.clientSignalBytes.Load(), f.daemonSignalBytes.Load()
	require.Less(t, clientBytes+daemonBytes, int64(64<<10), "control messages must remain bounded independently of the file")
	t.Logf("API client JSON bytes=%d, API daemon JSON bytes=%d", clientBytes, daemonBytes)
	t.Logf("HTTP start=%d bytes receipt=%d bytes; peer copied %d bytes with SHA256 %x; source preserved; fresh handler receipt and replay confirmed",
		len(start), len(finished), len(planted), manifest.SHA256)
}

func TestWorkspaceHandoffHTTPAbortsPartialSetup(t *testing.T) {
	for _, test := range []struct{ name, targetError, code string }{
		{"staging_error", "could not stage", "workspace_handoff_setup_failed"},
		{"occupied_target", "workspace transfer destination already exists", "workspace_handoff_destination_exists"},
	} {
		t.Run(test.name, func(t *testing.T) {
			f := newWorkspaceHandoffHTTPFixture(t)
			start := f.async(http.MethodPost, "", f.input)
			source := f.claim(f.source, protocol.WorkspaceTransferOffer)
			f.report(f.source, source, protocol.LocalReviewResult{WorkspaceTransfer: makeWorkspaceHandoffTestOffer("v=0\r\n", workspacetransfer.Manifest{SHA256: sha256.Sum256(nil)})})
			target := f.claim(f.destination, protocol.WorkspaceTransferReceiveOffer)
			f.report(f.destination, target, protocol.LocalReviewResult{Error: test.targetError})
			cleanup := f.claim(f.source, protocol.WorkspaceTransferCancel)
			require.Equal(t, "source-session", cleanup.WorkspaceTransfer.SessionID)
			f.report(f.source, cleanup, protocol.LocalReviewResult{})
			settled := f.expect(<-start, http.StatusOK, workspaceHandoffFailed)
			require.Contains(t, settled, `"error":"`+test.code+`"`)
			require.JSONEq(t, settled, f.expect(f.call(http.MethodPost, "", f.input), http.StatusOK, workspaceHandoffFailed))
		})
	}
}

func TestWorkspaceHandoffHTTPHandlesTargetTerminalStates(t *testing.T) {
	for _, tc := range []struct {
		name, method, expected string
		targetState            protocol.WorkspaceTransferReceiveState
	}{
		{"late_collision", http.MethodGet, workspaceHandoffFailed, protocol.WorkspaceTransferReceiveFailed},
		{"cancel", http.MethodDelete, workspaceHandoffCanceled, protocol.WorkspaceTransferReceiveCanceled},
		{"lost_target_session", http.MethodGet, workspaceHandoffUnknown, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newWorkspaceHandoffHTTPFixture(t)
			f.startSimulatedPeers()
			status := f.async(tc.method, f.idPath(), nil)
			action := protocol.WorkspaceTransferReceiveStatus
			if tc.method == http.MethodDelete {
				action = protocol.WorkspaceTransferReceiveCancel
			}
			command := f.claim(f.destination, action)
			receipt := workspaceHandoffTestReceipt(tc.targetState)
			if tc.name == "late_collision" {
				receipt.WorkspaceTransferReceive.Error = "workspace transfer destination already exists"
			}
			if tc.targetState == "" {
				receipt = protocol.LocalReviewResult{Error: "workspace receive session unavailable"}
			}
			f.report(f.destination, command, receipt)
			if tc.method == http.MethodDelete {
				command := f.claim(f.source, protocol.WorkspaceTransferCancel)
				require.Equal(t, "source-session", command.WorkspaceTransfer.SessionID)
				f.report(f.source, command, protocol.LocalReviewResult{})
			}
			settled := f.expect(<-status, http.StatusOK, tc.expected)
			replayed := f.expect(f.call(http.MethodPost, "", f.input), http.StatusOK, tc.expected)
			if tc.name == "late_collision" {
				require.Contains(t, settled, `"error":"workspace_handoff_destination_exists"`)
				require.JSONEq(t, settled, replayed)
				f.requireNoPendingHandoffProbe(f.source)
				f.requireNoPendingHandoffProbe(f.destination)
			}
			t.Logf("target %q settled durable HTTP state %s", tc.targetState, tc.expected)
		})
	}
}

func TestWorkspaceHandoffHTTPReportsOnlyValidReceivingProgress(t *testing.T) {
	f := newWorkspaceHandoffHTTPFixture(t)
	f.startSimulatedPeers()
	for _, tc := range []struct {
		progress *protocol.WorkspaceTransferProgress
		want     *protocol.WorkspaceTransferProgress
	}{
		{nil, nil},
		{&protocol.WorkspaceTransferProgress{ReceivedBytes: 20, TotalBytes: 10}, nil},
		{&protocol.WorkspaceTransferProgress{ReceivedBytes: 100, TotalBytes: 100}, &protocol.WorkspaceTransferProgress{ReceivedBytes: 100, TotalBytes: 100}},
		{&protocol.WorkspaceTransferProgress{ReceivedBytes: 50, TotalBytes: 100}, &protocol.WorkspaceTransferProgress{ReceivedBytes: 50, TotalBytes: 100}},
	} {
		status := f.async(http.MethodGet, f.idPath(), nil)
		command := f.claim(f.destination, protocol.WorkspaceTransferReceiveStatus)
		receipt := workspaceHandoffTestReceipt(protocol.WorkspaceTransferReceiving)
		receipt.WorkspaceTransferReceive.Progress = tc.progress
		f.report(f.destination, command, receipt)
		var response workspaceHandoffResponse
		require.NoError(t, json.Unmarshal([]byte(f.expect(<-status, http.StatusAccepted, workspaceHandoffReceiving)), &response))
		require.Equal(t, tc.want, response.Progress)
	}
}

func makeWorkspaceHandoffTestOffer(sdp string, manifest workspacetransfer.Manifest) *protocol.WorkspaceTransferResult {
	return &protocol.WorkspaceTransferResult{SessionID: "source-session", SDP: protocol.MirrorSessionDescription{Type: "offer", SDP: sdp},
		Size: manifest.Size, SHA256: hex.EncodeToString(manifest.SHA256[:]), ExpiresAt: time.Now().Add(time.Minute)}
}

func makeWorkspaceHandoffTestAnswer(sdp string) *protocol.WorkspaceTransferReceiveResult {
	return &protocol.WorkspaceTransferReceiveResult{SessionID: "destination-session", SDP: &protocol.MirrorSessionDescription{Type: "answer", SDP: sdp},
		ExpiresAt: time.Now().Add(time.Minute), State: protocol.WorkspaceTransferReceiving}
}

func workspaceHandoffTestReceipt(state protocol.WorkspaceTransferReceiveState) protocol.LocalReviewResult {
	return protocol.LocalReviewResult{WorkspaceTransferReceive: &protocol.WorkspaceTransferReceiveResult{SessionID: "destination-session", State: state}}
}

func (f *workspaceHandoffHTTPFixture) startSimulatedPeers() {
	f.startSimulatedPeersWithManifest(workspacetransfer.Manifest{SHA256: sha256.Sum256(nil)})
}

func (f *workspaceHandoffHTTPFixture) startSimulatedPeersWithManifest(manifest workspacetransfer.Manifest) {
	f.t.Helper()
	started := f.async(http.MethodPost, "", f.input)
	offer := f.claim(f.source, protocol.WorkspaceTransferOffer)
	f.report(f.source, offer, protocol.LocalReviewResult{WorkspaceTransfer: makeWorkspaceHandoffTestOffer("v=0\r\n", manifest)})
	answer := f.claim(f.destination, protocol.WorkspaceTransferReceiveOffer)
	f.report(f.destination, answer, protocol.LocalReviewResult{WorkspaceTransferReceive: makeWorkspaceHandoffTestAnswer("v=0\r\n")})
	apply := f.claim(f.source, protocol.WorkspaceTransferAnswer)
	f.report(f.source, apply, protocol.LocalReviewResult{})
	f.expect(<-started, http.StatusAccepted, workspaceHandoffReceiving)
}
