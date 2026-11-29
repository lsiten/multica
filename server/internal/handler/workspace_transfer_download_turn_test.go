package handler

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/multica-ai/multica/server/internal/middleware"
	"github.com/multica-ai/multica/server/internal/mirror"
	"github.com/multica-ai/multica/server/internal/testutil"
	"github.com/multica-ai/multica/server/internal/workspacetransfer"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/pion/webrtc/v4"
	"github.com/stretchr/testify/require"
)

func TestWorkspaceDownloadHTTPUsesDeploymentTURNPolicy(t *testing.T) {
	for _, tc := range []struct {
		name, policy string
		cancel       bool
	}{
		{"direct_preferred", mirror.NetworkTransportPolicyAll, false},
		{"forced_relay", mirror.NetworkTransportPolicyRelay, false},
		{"forced_relay_cancel", mirror.NetworkTransportPolicyRelay, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			verifyWorkspaceDownloadTURNPolicy(t, tc.policy, tc.cancel)
		})
	}
}

func verifyWorkspaceDownloadTURNPolicy(t *testing.T, policy string, cancelDuringData bool) {
	t.Helper()
	f := newWorkspaceHandoffHTTPFixture(t)
	wire := configureHandoffTURN(t, f.handler, policy)
	dbfx.Exec(t, "UPDATE agent_runtime SET metadata = '{}' WHERE id = $1", f.source.runtime)
	metadata, err := json.Marshal(map[string][]string{"capabilities": {
		protocol.DaemonCapabilityWorkspaceTransferDownloadV1,
		protocol.DaemonCapabilityWorkspaceTransferDownloadLeaseV1,
		protocol.DaemonCapabilityWorkspaceTransferDownloadRevisionV1,
		protocol.DaemonCapabilityWorkspaceTransferDownloadAffinityV1,
	}})
	require.NoError(t, err)
	f.source.runtime = dbfx.Runtime(t, "older download runtime on the registered daemon", testutil.Cols{
		"daemon_id": f.source.host, "runtime_mode": "local", "provider": "pi", "metadata": string(metadata),
		"last_seen_at": testutil.Raw("now() - interval '1 minute'"),
	})

	router := chi.NewRouter()
	router.Use(middleware.Auth(f.handler.Queries, nil, nil, nil))
	router.Use(middleware.RequireWorkspaceMember(f.handler.Queries))
	router.Use(RequireHumanActor)
	router.Post(workspaceDownloadPath, f.handler.SignalWorkspaceDownload)

	var clientSignalBytes int64
	instanceToken := strings.Repeat("A", 26)
	reply := func(input workspaceDownloadRequest, query string, action string, runtimeReply func(protocol.LocalReviewCommand) protocol.LocalReviewResult) *httptest.ResponseRecorder {
		t.Helper()
		request := newRequestAsUser("", http.MethodPost, workspaceDownloadPath+query, input).WithContext(f.ctx)
		request.Header.Set("Authorization", "Bearer "+f.token)
		rec := httptest.NewRecorder()
		done := make(chan struct{})
		go func() {
			defer close(done)
			router.ServeHTTP(rec, request)
		}()
		command := f.claimAs(f.source, action, instanceToken)
		require.Equal(t, input.FileID, command.FileID)
		require.Equal(t, "source.bin", command.RelativePath)
		f.report(f.source, command, runtimeReply(command))
		select {
		case <-done:
		case <-f.ctx.Done():
			t.Fatalf("waiting for download %s: %v", action, f.ctx.Err())
		}
		require.Equal(t, "no-store", rec.Header().Get("Cache-Control"))
		clientSignalBytes += request.ContentLength + int64(rec.Body.Len())
		return rec
	}

	payload := bytes.Repeat([]byte("workspace-download-rtc-only-\x00\xff"), 90_000)
	manifest := workspacetransfer.Manifest{Size: int64(len(payload)), SHA256: sha256.Sum256(payload)}
	input := workspaceDownloadRequest{
		Action: "offer", RuntimeID: f.source.runtime, ProjectResourceID: f.source.resource,
		FileID: f.input.Source.FileID, Path: f.source.path, SnapshotID: strings.Repeat("a", 64),
	}
	var sender *workspacetransfer.Sender
	offerResponse := reply(input, "?windowed=1&lease=1", protocol.WorkspaceTransferOffer, func(command protocol.LocalReviewCommand) protocol.LocalReviewResult {
		signal := command.WorkspaceTransfer
		require.NotNil(t, signal.ICE)
		require.Equal(t, f.handler.cfg.MirrorICE.Protocol(), *signal.ICE)
		require.NotNil(t, signal.LeaseExpiresAt)
		require.True(t, signal.Windowed)
		require.True(t, signal.RequireClaimantInstance)
		require.Equal(t, protocol.LocalReviewInstance(instanceToken), signal.ClaimantInstance)
		require.Equal(t, input.SnapshotID, command.SnapshotID)
		peer, desc, err := workspacetransfer.NewOffer(f.ctx, mirror.ICEConfigFromProtocol(*signal.ICE).Pion())
		require.NoError(t, err)
		sender = peer
		t.Cleanup(func() { _ = peer.Close() })
		return protocol.LocalReviewResult{WorkspaceTransfer: &protocol.WorkspaceTransferResult{
			SessionID: protocol.WorkspaceDownloadSessionID(signal.ClaimantInstance, strings.Repeat("a", 48)), SDP: protocol.MirrorSessionDescription{Type: "offer", SDP: desc.SDP},
			Size: manifest.Size, SHA256: hex.EncodeToString(manifest.SHA256[:]),
			ExpiresAt: time.Now().Add(30 * time.Second), LeaseExpiresAt: signal.LeaseExpiresAt,
			Windowed: true, ContentRevision: command.SnapshotID,
		}}
	})
	require.Equal(t, http.StatusOK, offerResponse.Code)
	require.NotContains(t, offerResponse.Body.String(), "workspace-download-rtc-only")
	var offer workspaceDownloadOffer
	require.NoError(t, json.Unmarshal(offerResponse.Body.Bytes(), &offer))
	require.Equal(t, f.handler.cfg.MirrorICE.Protocol(), offer.ICE)
	require.NotNil(t, offer.LeaseExpiresAt)
	require.True(t, offer.LeaseExpiresAt.After(time.Now()))
	require.True(t, offer.Windowed)
	receiver, answer, err := workspacetransfer.NewAnswer(f.ctx, mirror.ICEConfigFromProtocol(offer.ICE).Pion(), webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: offer.SDP.SDP})
	require.NoError(t, err)
	t.Cleanup(func() { _ = receiver.Close() })
	input.Action, input.SessionID = "answer", offer.SessionID
	input.SDP = &protocol.MirrorSessionDescription{Type: "answer", SDP: answer.SDP}
	var confirmedAnswer protocol.MirrorSessionDescription
	answerResponse := reply(input, "", protocol.WorkspaceTransferAnswer, func(command protocol.LocalReviewCommand) protocol.LocalReviewResult {
		require.Equal(t, input.SessionID, command.WorkspaceTransfer.SessionID)
		require.Equal(t, input.SDP, command.WorkspaceTransfer.SDP)
		require.Nil(t, command.WorkspaceTransfer.ICE)
		confirmedAnswer = *command.WorkspaceTransfer.SDP
		return protocol.LocalReviewResult{}
	})
	require.Equal(t, http.StatusNoContent, answerResponse.Code)
	require.Zero(t, answerResponse.Body.Len())
	require.NoError(t, sender.ApplyAnswer(f.ctx, webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: confirmedAnswer.SDP}))

	transferCtx, cancel := context.WithCancel(f.ctx)
	defer cancel()
	staged := &turnDownloadBuffer{window: make(chan struct{})}
	reader := io.Reader(bytes.NewReader(payload))
	if cancelDuringData {
		tail, writer := io.Pipe()
		defer writer.Close()
		defer tail.Close()
		reader = io.MultiReader(bytes.NewReader(payload[:2<<20]), tail)
		stopTail := context.AfterFunc(transferCtx, func() { _ = writer.CloseWithError(transferCtx.Err()) })
		defer stopTail()
	}
	sent, received := make(chan error, 1), make(chan error, 1)
	go func() {
		received <- receiver.ReceiveWindowed(f.ctx, workspacetransfer.Destination{Manifest: manifest, Writer: staged})
	}()
	go func() {
		sent <- sender.SendWindowed(transferCtx, workspacetransfer.Source{Manifest: manifest, Reader: reader})
	}()
	if cancelDuringData {
		select {
		case <-staged.window:
		case <-f.ctx.Done():
			t.Fatal("download did not stage its first window before cancel")
		}
		input.Action, input.SDP = "cancel", nil
		response := reply(input, "", protocol.WorkspaceTransferCancel, func(command protocol.LocalReviewCommand) protocol.LocalReviewResult {
			require.Equal(t, input.SessionID, command.WorkspaceTransfer.SessionID)
			require.Nil(t, command.WorkspaceTransfer.SDP)
			require.Nil(t, command.WorkspaceTransfer.ICE)
			cancel()
			require.ErrorIs(t, <-sent, context.Canceled)
			return protocol.LocalReviewResult{}
		})
		require.Equal(t, http.StatusNoContent, response.Code)
		require.Zero(t, response.Body.Len())
		require.Error(t, <-received)
		require.Equal(t, 2<<20, staged.Len())
		verifyHandoffTURNBytes(t, wire, policy, int64(staged.Len()))
	} else {
		require.NoError(t, <-sent)
		require.NoError(t, <-received)
		require.Equal(t, manifest.SHA256, sha256.Sum256(staged.Bytes()))
		verifyHandoffTURNBytes(t, wire, policy, manifest.Size)
	}
	daemonSignalBytes := f.daemonSignalBytes.Load()
	require.Less(t, clientSignalBytes+daemonSignalBytes, int64(64<<10))
	t.Logf("download staged %d bytes, canceled=%t, API client JSON bytes=%d, API daemon JSON bytes=%d",
		staged.Len(), cancelDuringData, clientSignalBytes, daemonSignalBytes)
}

type turnDownloadBuffer struct {
	bytes.Buffer
	window chan struct{}
}

func (b *turnDownloadBuffer) Write(p []byte) (int, error) {
	before := b.Len()
	n, err := b.Buffer.Write(p)
	if before < 2<<20 && b.Len() >= 2<<20 {
		close(b.window)
	}
	return n, err
}
