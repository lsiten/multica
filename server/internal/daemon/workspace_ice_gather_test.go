package daemon

import (
	"bytes"
	"context"
	"crypto/sha256"
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/daemon/workspacefiles"
	"github.com/multica-ai/multica/server/internal/mirror"
	"github.com/multica-ai/multica/server/internal/workspacereviewpeer"
	"github.com/multica-ai/multica/server/internal/workspacetransfer"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/pion/webrtc/v4"
	"github.com/stretchr/testify/require"
)

func TestWorkspaceSignalingUsesWorkingRelayWhileAnotherTURNServerIsSilent(t *testing.T) {
	healthyICE, mixedICE, silent, wire := workspaceSilentTURN(t)
	healthyConfig := mirror.ICEConfigFromProtocol(healthyICE).Pion()
	mixedConfig := mirror.ICEConfigFromProtocol(mixedICE).Pion()

	t.Run("registered metadata reply", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(t.Context(), 12*time.Second)
		defer cancel()
		d := reviewPeerTestDaemon(t, ctx)
		repo := createWorktreeTestRepo(t)
		const body = "fixture document body"
		workspacePagingWrite(t, repo, "notes.txt", body)
		client, offer, err := workspacereviewpeer.NewOffer(ctx, healthyConfig)
		require.NoError(t, err)
		t.Cleanup(func() { require.NoError(t, client.Close()) })

		command := reviewPeerProjectCommand(repo)
		command.Action = protocol.WorkspaceReviewPeerOffer
		command.WorkspaceReviewPeer = &protocol.WorkspaceReviewPeerCommand{
			ICE: &mixedICE, SDP: &protocol.MirrorSessionDescription{Type: "offer", SDP: offer.SDP},
		}
		start := time.Now()
		signaling, stop := context.WithTimeout(ctx, 4*time.Second)
		result := reviewPeerRelay(t, signaling, d, command)
		stop()
		require.Empty(t, result.Error)
		require.NotNil(t, result.WorkspaceReviewPeer)
		answer := result.WorkspaceReviewPeer.SDP
		require.NotNil(t, answer)
		require.Contains(t, answer.SDP, " typ relay")
		t.Logf("metadata SDP in %s", time.Since(start))
		require.NoError(t, client.ApplyAnswer(ctx, webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: answer.SDP}))
		beforeRead := wire.forwarded.Load()
		var page workspaceReviewDirectoryPage
		raw := reviewPeerRead(t, ctx, client, workspacereviewpeer.Request{Operation: workspacereviewpeer.ListDirectories, Limit: 20}, &page)
		require.Contains(t, raw, "notes.txt")
		require.NotContains(t, raw, body)
		var history workspaceReviewHistoryPage
		reviewPeerRead(t, ctx, client, workspacereviewpeer.Request{Operation: workspacereviewpeer.GitHistory, Limit: 10}, &history)
		require.Equal(t, worktreeTestGit(t, repo, "rev-parse", "HEAD"), history.Head)
		require.Greater(t, wire.forwarded.Load(), beforeRead)
	})

	t.Run("transfer offer and answer", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(t.Context(), 12*time.Second)
		defer cancel()
		signaling, stop := context.WithTimeout(ctx, 4*time.Second)
		start := time.Now()
		sender, offer, err := workspacetransfer.NewOffer(signaling, mixedConfig)
		stop()
		require.NoError(t, err)
		t.Cleanup(func() { require.NoError(t, sender.Close()) })
		require.Contains(t, offer.SDP, " typ relay")
		t.Logf("transfer offer in %s", time.Since(start))

		signaling, stop = context.WithTimeout(ctx, 4*time.Second)
		start = time.Now()
		receiver, answer, err := workspacetransfer.NewAnswer(signaling, mixedConfig, offer)
		stop()
		require.NoError(t, err)
		t.Cleanup(func() { require.NoError(t, receiver.Close()) })
		require.Contains(t, answer.SDP, " typ relay")
		t.Logf("transfer answer in %s", time.Since(start))
		require.NoError(t, sender.ApplyAnswer(ctx, answer))

		payload := bytes.Repeat([]byte{0, 1, 255}, 16384)
		manifest := workspacetransfer.Manifest{Size: int64(len(payload)), SHA256: sha256.Sum256(payload)}
		var received bytes.Buffer
		done := make(chan error, 1)
		beforeTransfer := wire.forwarded.Load()
		go func() {
			done <- receiver.Receive(ctx, workspacetransfer.Destination{Manifest: manifest, Writer: &received})
		}()
		require.NoError(t, sender.Send(ctx, workspacetransfer.Source{Manifest: manifest, Reader: bytes.NewReader(payload)}))
		require.NoError(t, <-done)
		require.Equal(t, manifest.SHA256, sha256.Sum256(received.Bytes()))
		require.Greater(t, wire.forwarded.Load()-beforeTransfer, int64(len(payload)))
	})

	require.NoError(t, silent.SetReadDeadline(time.Now().Add(time.Second)))
	var request [512]byte
	size, _, err := silent.ReadFrom(request[:])
	require.NoError(t, err)
	require.Positive(t, size)
}

func TestWorkspaceCancellationReturnsWhileSilentTURNIsStillClosing(t *testing.T) {
	healthyICE, mixedICE, _, _ := workspaceSilentTURN(t)
	t.Run("download awaiting answer", func(t *testing.T) {
		d := reviewPeerTestDaemon(t, t.Context())
		root := t.TempDir()
		require.NoError(t, os.WriteFile(filepath.Join(root, "payload.bin"), []byte("fixture"), 0o600))
		command := protocol.LocalReviewCommand{
			Action: protocol.WorkspaceTransferOffer, WorkspaceID: "ws1", RuntimeID: "runtime", ProjectResourceID: "resource",
			ActorID: "actor", FileID: "file", Path: root, DirectoryRoot: root, RelativePath: "payload.bin",
			WorkspaceTransfer: &protocol.WorkspaceTransferCommand{ICE: &mixedICE},
		}
		offered := d.runWorkspaceDownload(t.Context(), command)
		require.Empty(t, offered.Error)
		require.NotNil(t, offered.WorkspaceTransfer)
		id := offered.WorkspaceTransfer.SessionID
		t.Cleanup(func() {
			require.Eventually(t, func() bool {
				d.workspaceDownloads.mu.Lock()
				defer d.workspaceDownloads.mu.Unlock()
				return d.workspaceDownloads.sessions[id] == nil
			}, 12*time.Second, 25*time.Millisecond)
		})
		command.Action = protocol.WorkspaceTransferCancel
		command.WorkspaceTransfer = &protocol.WorkspaceTransferCommand{SessionID: id}
		ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
		defer cancel()
		start := time.Now()
		result := d.runWorkspaceDownload(ctx, command)
		require.Empty(t, result.Error)
		t.Logf("download cancellation acknowledged in %s", time.Since(start))
		d.workspaceDownloads.mu.Lock()
		reserved := d.workspaceDownloads.sessions[id] != nil
		d.workspaceDownloads.mu.Unlock()
		require.True(t, reserved, "closing download must retain its transport capacity")
	})

	t.Run("handoff awaiting data channel", func(t *testing.T) {
		if !workspacefiles.SupportsHandoff() {
			t.Skip("platform does not support anchored workspace handoff")
		}
		d := reviewPeerTestDaemon(t, t.Context())
		d.localPathLocks = NewLocalPathLocker()
		root := t.TempDir()
		sender, offer, err := workspacetransfer.NewOffer(t.Context(), mirror.ICEConfigFromProtocol(healthyICE).Pion())
		require.NoError(t, err)
		t.Cleanup(func() { require.NoError(t, sender.Close()) })
		manifest := workspacetransfer.Manifest{Size: 1, SHA256: sha256.Sum256([]byte{7})}
		command := receiveTestOffer(root, offer, manifest)
		command.WorkspaceID, command.RuntimeID = "ws1", "runtime"
		command.WorkspaceTransferReceive.ICE = &mixedICE
		offered := d.runWorkspaceReceive(t.Context(), command)
		require.Empty(t, offered.Error)
		require.NotNil(t, offered.WorkspaceTransferReceive)
		t.Cleanup(func() {
			require.Eventually(t, func() bool {
				d.workspaceReceives.mu.Lock()
				defer d.workspaceReceives.mu.Unlock()
				return d.workspaceReceives.active == 0
			}, 12*time.Second, 25*time.Millisecond)
		})
		stagePattern := filepath.Join(root, ".multica", "workspace-handoff", "handoff-*")
		stages, err := filepath.Glob(stagePattern)
		require.NoError(t, err)
		require.Len(t, stages, 1)
		command.Action = protocol.WorkspaceTransferReceiveCancel
		command.WorkspaceTransferReceive = &protocol.WorkspaceTransferReceiveCommand{SessionID: offered.WorkspaceTransferReceive.SessionID}
		ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
		defer cancel()
		start := time.Now()
		result := d.runWorkspaceReceive(ctx, command)
		require.Empty(t, result.Error)
		require.NotNil(t, result.WorkspaceTransferReceive)
		require.Equal(t, protocol.WorkspaceTransferReceiveCanceled, result.WorkspaceTransferReceive.State)
		t.Logf("handoff cancellation acknowledged in %s", time.Since(start))
		d.workspaceReceives.mu.Lock()
		active := d.workspaceReceives.active
		d.workspaceReceives.mu.Unlock()
		require.Equal(t, 1, active, "closing handoff must retain its transport capacity")
		stages, err = filepath.Glob(stagePattern)
		require.NoError(t, err)
		require.Empty(t, stages)
		require.NoFileExists(t, filepath.Join(root, command.RelativePath))
	})
}

func workspaceSilentTURN(t *testing.T) (protocol.MirrorICEConfig, protocol.MirrorICEConfig, net.PacketConn, *workspaceTURNPacketConn) {
	t.Helper()
	silent, err := net.ListenPacket("udp4", "127.0.0.1:0")
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, silent.Close()) })
	healthyICE, wire := interruptibleWorkspaceTURN(t)
	mixedICE := healthyICE
	server := healthyICE.ICEServers[0]
	server.URLs = []string{"turn:" + silent.LocalAddr().String() + "?transport=udp", server.URLs[0]}
	mixedICE.ICEServers = []protocol.MirrorICEServer{server}
	return healthyICE, mixedICE, silent, wire
}

func TestWorkspaceReviewCloseRetainsCapacityUntilTURNStops(t *testing.T) {
	healthyICE, mixedICE, _, _ := workspaceSilentTURN(t)
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	d := reviewPeerTestDaemon(t, ctx)
	repo := createWorktreeTestRepo(t)
	workspacePagingWrite(t, repo, "notes.txt", "file body")
	client, offer, err := workspacereviewpeer.NewOffer(ctx, mirror.ICEConfigFromProtocol(healthyICE).Pion())
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, client.Close()) })
	request := reviewPeerProjectCommand(repo)
	request.Action = protocol.WorkspaceReviewPeerOffer
	request.WorkspaceReviewPeer = &protocol.WorkspaceReviewPeerCommand{
		ICE: &mixedICE, SDP: &protocol.MirrorSessionDescription{Type: "offer", SDP: offer.SDP},
	}
	created := d.runWorkspaceReviewPeer(ctx, request)
	require.Empty(t, created.Error)
	require.NotNil(t, created.WorkspaceReviewPeer)
	id := created.WorkspaceReviewPeer.SessionID
	answer := created.WorkspaceReviewPeer.SDP
	require.NotNil(t, answer)
	require.NoError(t, client.ApplyAnswer(ctx, webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: answer.SDP}))
	var history workspaceReviewHistoryPage
	reviewPeerRead(t, ctx, client, workspacereviewpeer.Request{Operation: workspacereviewpeer.GitHistory, Limit: 10}, &history)
	require.Equal(t, worktreeTestGit(t, repo, "rev-parse", "HEAD"), history.Head)

	for range maxWorkspaceReviewPeers - 1 {
		spare, err := newWorkspaceReviewSession(ctx, workspaceReviewPeerScope{})
		require.NoError(t, err)
		defer spare.cancel()
		require.True(t, d.workspaceReviewPeers.reserve(spare))
	}
	closed := request
	closed.Action = protocol.WorkspaceReviewPeerClose
	closed.WorkspaceReviewPeer = &protocol.WorkspaceReviewPeerCommand{SessionID: id}
	closeCtx, stop := context.WithTimeout(ctx, time.Second)
	defer stop()
	start := time.Now()
	require.Empty(t, d.runWorkspaceReviewPeer(closeCtx, closed).Error)
	t.Logf("metadata revoke acknowledged in %s", time.Since(start))

	closed.Action = protocol.WorkspaceReviewPeerRefresh
	require.Equal(t, errWorkspaceReviewPeerScope.Error(), d.runWorkspaceReviewPeer(ctx, closed).Error)
	require.Equal(t, errWorkspaceReviewPeerBusy.Error(), d.runWorkspaceReviewPeer(ctx, request).Error)
	require.Eventually(t, func() bool {
		d.workspaceReviewPeers.mu.Lock()
		defer d.workspaceReviewPeers.mu.Unlock()
		return len(d.workspaceReviewPeers.sessions) == maxWorkspaceReviewPeers-1
	}, 10*time.Second, 25*time.Millisecond)
	t.Logf("closing metadata peer released its reservation after %s", time.Since(start))

	replacement, replacementOffer, err := workspacereviewpeer.NewOffer(ctx, mirror.ICEConfigFromProtocol(healthyICE).Pion())
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, replacement.Close()) })
	request.WorkspaceReviewPeer = &protocol.WorkspaceReviewPeerCommand{
		ICE: &healthyICE, SDP: &protocol.MirrorSessionDescription{Type: "offer", SDP: replacementOffer.SDP},
	}
	reopened := d.runWorkspaceReviewPeer(ctx, request)
	require.Empty(t, reopened.Error)
	require.NotNil(t, reopened.WorkspaceReviewPeer)
	require.NotEqual(t, id, reopened.WorkspaceReviewPeer.SessionID)
	replacementAnswer := reopened.WorkspaceReviewPeer.SDP
	require.NotNil(t, replacementAnswer)
	require.NoError(t, replacement.ApplyAnswer(ctx, webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: replacementAnswer.SDP}))
	var directory workspaceReviewDirectoryPage
	raw := reviewPeerRead(t, ctx, replacement, workspacereviewpeer.Request{Operation: workspacereviewpeer.ListDirectories, Limit: 10}, &directory)
	require.Contains(t, raw, "notes.txt")
	require.NotContains(t, raw, "file body")
}
