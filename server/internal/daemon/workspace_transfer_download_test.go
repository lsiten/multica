package daemon

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/mirror"
	"github.com/multica-ai/multica/server/internal/workspacetransfer"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/pion/webrtc/v4"
	"github.com/stretchr/testify/require"
)

type interruptedDownloadWriter struct {
	*bytes.Buffer
	limit int
}

var errTestDownloadInterrupted = errors.New("test download interrupted")

func (w interruptedDownloadWriter) Write(chunk []byte) (int, error) {
	if w.Len() >= w.limit {
		return 0, errTestDownloadInterrupted
	}
	return w.Buffer.Write(chunk)
}

func TestWorkspaceDownloadResumesWithOnlyTheVerifiedSuffix(t *testing.T) {
	send := workspaceDownloadTestRelay(t)
	root := t.TempDir()
	offset := protocol.WorkspaceDownloadWindowBytes
	content := append(bytes.Repeat([]byte{0xe1}, offset), bytes.Repeat([]byte{0x11, 0x02}, 1<<16)...)
	require.NoError(t, os.WriteFile(filepath.Join(root, "source.bin"), content, 0o600))
	fullDigest := sha256.Sum256(content)
	suffix := content[offset:]
	suffixDigest := sha256.Sum256(suffix)
	command := protocol.LocalReviewCommand{
		ID: "download", ClaimToken: "claim", Action: protocol.WorkspaceTransferOffer,
		WorkspaceID: "ws-leader", RuntimeID: "rt-leader", ProjectResourceID: "resource", ActorID: "actor",
		FileID: "file", Path: root, DirectoryRoot: root, RelativePath: "source.bin",
		WorkspaceTransfer: &protocol.WorkspaceTransferCommand{Windowed: true, ClaimantInstance: protocol.LocalReviewInstance(strings.Repeat("A", 26))},
	}
	ctx, stop := context.WithTimeout(t.Context(), 15*time.Second)
	defer stop()
	connect := func(offer *protocol.WorkspaceTransferResult) *workspacetransfer.Receiver {
		t.Helper()
		var ice webrtc.Configuration
		if plan := command.WorkspaceTransfer.ICE; plan != nil {
			ice = mirror.ICEConfigFromProtocol(*plan).Pion()
		}
		receiver, answer, err := workspacetransfer.NewAnswer(ctx, ice, webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: offer.SDP.SDP})
		require.NoError(t, err)
		t.Cleanup(func() { receiver.Close() })
		answerCommand := command
		answerCommand.Action = protocol.WorkspaceTransferAnswer
		answerCommand.WorkspaceTransfer = &protocol.WorkspaceTransferCommand{SessionID: offer.SessionID, SDP: &protocol.MirrorSessionDescription{Type: "answer", SDP: answer.SDP}}
		require.Empty(t, send(answerCommand).Error)
		return receiver
	}
	first := send(command)
	require.Empty(t, first.Error)
	require.NotNil(t, first.WorkspaceTransfer)
	require.Equal(t, command.WorkspaceTransfer.ClaimantInstance, (protocol.LocalReviewCommand{
		Action: protocol.WorkspaceTransferAnswer, WorkspaceTransfer: &protocol.WorkspaceTransferCommand{SessionID: first.WorkspaceTransfer.SessionID},
	}).RelayInstance())
	var staged bytes.Buffer
	firstPeer := connect(first.WorkspaceTransfer)
	require.ErrorIs(t, firstPeer.ReceiveWindowed(ctx, workspacetransfer.Destination{
		Manifest: workspacetransfer.Manifest{Size: int64(len(content)), SHA256: fullDigest},
		Writer:   interruptedDownloadWriter{Buffer: &staged, limit: offset},
	}), errTestDownloadInterrupted)
	firstPeer.Close()
	require.Equal(t, content[:offset], staged.Bytes())

	command.WorkspaceTransfer.Resume = &protocol.WorkspaceDownloadResumeRequest{Offset: int64(offset), SHA256: hex.EncodeToString(fullDigest[:])}
	changed := bytes.Clone(content)
	changed[0] ^= 0xff
	require.NoError(t, os.WriteFile(filepath.Join(root, "source.bin"), changed, 0o600))
	stale := send(command)
	require.Equal(t, protocol.WorkspaceDownloadRevisionChanged, stale.Error)
	require.Nil(t, stale.WorkspaceTransfer)
	require.NoError(t, os.WriteFile(filepath.Join(root, "source.bin"), content, 0o600))
	relay, wire := interruptibleWorkspaceTURN(t)
	command.WorkspaceTransfer.ICE = &relay
	command.WorkspaceTransfer.ClaimantInstance = protocol.LocalReviewInstance(strings.Repeat("B", 26))
	result := send(command)
	require.Empty(t, result.Error)
	offer := result.WorkspaceTransfer
	require.NotNil(t, offer)
	require.Equal(t, int64(len(content)), offer.Size)
	require.Equal(t, command.WorkspaceTransfer.Resume.SHA256, offer.SHA256)
	require.Equal(t, &protocol.WorkspaceDownloadResumeResult{Offset: int64(offset), SuffixSHA256: hex.EncodeToString(suffixDigest[:])}, offer.Resume)
	require.NotEqual(t, first.WorkspaceTransfer.SessionID, offer.SessionID)
	require.Equal(t, command.WorkspaceTransfer.ClaimantInstance, (protocol.LocalReviewCommand{
		Action: protocol.WorkspaceTransferAnswer, WorkspaceTransfer: &protocol.WorkspaceTransferCommand{SessionID: offer.SessionID},
	}).RelayInstance())
	receiver := connect(offer)
	var received bytes.Buffer
	require.NoError(t, receiver.ReceiveWindowed(ctx, workspacetransfer.Destination{
		Manifest: workspacetransfer.Manifest{Size: int64(len(suffix)), SHA256: suffixDigest}, Writer: &received,
	}))
	require.Equal(t, suffix, received.Bytes())
	require.Greater(t, wire.forwarded.Load(), int64(received.Len()))
	staged.Write(received.Bytes())
	require.Equal(t, fullDigest, sha256.Sum256(staged.Bytes()))
	t.Logf("new Pion peer received %d suffix bytes through TURN after %d staged direct bytes; TURN forwarded %d UDP bytes", received.Len(), offset, wire.forwarded.Load())
}

func TestWorkspaceDownloadStreamsBinaryThroughRelayAndEnvironmentChild(t *testing.T) {
	send := workspaceDownloadTestRelay(t)
	root := t.TempDir()
	path := filepath.Join(root, "payload.bin")
	content := bytes.Repeat([]byte{0x00, 0xff, 0x93, 0xca, 0x11}, 102_400)
	if err := os.WriteFile(path, content, 0o600); err != nil {
		t.Fatal(err)
	}
	selected, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	info, err := selected.Stat()
	if err != nil {
		selected.Close()
		t.Fatal(err)
	}
	revision := workspaceFileContentRevision(selected, info)
	selected.Close()
	command := protocol.LocalReviewCommand{
		ID: "download", ClaimToken: "claim", Action: protocol.WorkspaceTransferOffer,
		WorkspaceID: "ws-leader", RuntimeID: "rt-leader", ProjectResourceID: "resource", ActorID: "actor",
		FileID: "file", Path: root, DirectoryRoot: root, RelativePath: "payload.bin", SnapshotID: revision,
		WorkspaceTransfer: &protocol.WorkspaceTransferCommand{},
	}
	initialDeadline := time.Now().Add(protocol.WorkspaceDownloadLeaseTTL)
	command.WorkspaceTransfer.LeaseExpiresAt = &initialDeadline
	retry := command
	result := send(command)
	offer := result.WorkspaceTransfer
	if result.Error != "" || offer == nil || result.ClaimToken != "claim" {
		t.Fatalf("offer rejected: %q", result.Error)
	}
	if len(result.Page) != 0 || string(result.Snapshot) != "null" || len(result.Edit) != 0 || len(result.Review) != 0 {
		t.Fatal("offer placed file data in the review result")
	}
	digest := sha256.Sum256(content)
	if offer.Size != int64(len(content)) || offer.SHA256 != hex.EncodeToString(digest[:]) || offer.ContentRevision != revision ||
		offer.SessionID == "" || offer.Windowed || !offer.ExpiresAt.After(time.Now()) ||
		offer.LeaseExpiresAt == nil || !offer.LeaseExpiresAt.Equal(initialDeadline) {
		t.Fatal("offer metadata did not match the selected source")
	}

	ctx, stop := context.WithTimeout(t.Context(), 15*time.Second)
	defer stop()
	receiver, answer, err := workspacetransfer.NewAnswer(ctx, webrtc.Configuration{}, webrtc.SessionDescription{
		Type: webrtc.SDPTypeOffer, SDP: offer.SDP.SDP,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer receiver.Close()
	command.Action = protocol.WorkspaceTransferAnswer
	command.WorkspaceTransfer = &protocol.WorkspaceTransferCommand{
		SessionID: offer.SessionID, SDP: &protocol.MirrorSessionDescription{Type: "answer", SDP: answer.SDP},
	}
	wrong := []struct {
		name   string
		change func(*protocol.LocalReviewCommand)
	}{
		{"actor", func(c *protocol.LocalReviewCommand) { c.ActorID = "different" }},
		{"workspace", func(c *protocol.LocalReviewCommand) { c.WorkspaceID = "different" }},
		{"runtime", func(c *protocol.LocalReviewCommand) { c.RuntimeID = "different" }},
		{"resource", func(c *protocol.LocalReviewCommand) { c.ProjectResourceID = "different" }},
		{"resource kind", func(c *protocol.LocalReviewCommand) { c.ProjectResourceID, c.TaskID = "", "different" }},
		{"file identity", func(c *protocol.LocalReviewCommand) { c.FileID = "different" }},
		{"directory", func(c *protocol.LocalReviewCommand) { c.Path = filepath.Dir(root) }},
		{"directory root", func(c *protocol.LocalReviewCommand) { c.DirectoryRoot = filepath.Dir(root) }},
		{"relative path", func(c *protocol.LocalReviewCommand) { c.RelativePath = "different" }},
		{"session", func(c *protocol.LocalReviewCommand) { c.WorkspaceTransfer.SessionID = "different" }},
	}
	for _, scope := range wrong {
		t.Run(scope.name, func(t *testing.T) {
			changed := command
			signal := *command.WorkspaceTransfer
			changed.WorkspaceTransfer = &signal
			scope.change(&changed)
			if result := send(changed); result.Error == "" {
				t.Fatal("answer accepted from a different binding")
			}
		})
	}
	result = send(command)
	if result.Error != "" || result.WorkspaceTransfer != nil {
		t.Fatalf("answer rejected: %q", result.Error)
	}
	if result := send(command); result.Error == "" {
		t.Fatal("session accepted a replayed answer")
	}
	renewal := command
	renewal.Action = protocol.WorkspaceTransferRenew
	renewedDeadline := time.Now().Add(protocol.WorkspaceDownloadLeaseTTL)
	renewal.WorkspaceTransfer = &protocol.WorkspaceTransferCommand{SessionID: offer.SessionID, LeaseExpiresAt: &renewedDeadline}
	if result := send(renewal); result.Error != "" || result.WorkspaceTransfer != nil {
		t.Fatalf("lease renewal did not pass through the environment child: %q", result.Error)
	}
	var destination bytes.Buffer
	if err := receiver.Receive(ctx, workspacetransfer.Destination{
		Manifest: workspacetransfer.Manifest{Size: offer.Size, SHA256: digest}, Writer: &destination,
	}); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(destination.Bytes(), content) {
		t.Fatal("peer received different bytes")
	}
	replacement := bytes.Clone(content)
	replacement[0] ^= 1
	alternate := filepath.Join(root, "replacement.bin")
	if err := os.WriteFile(alternate, replacement, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(alternate, path); err != nil {
		t.Fatal(err)
	}
	retry.WorkspaceTransfer = &protocol.WorkspaceTransferCommand{}
	if stale := send(retry); stale.Error != protocol.WorkspaceDownloadRevisionChanged || stale.WorkspaceTransfer != nil {
		t.Fatalf("retry returned a transfer offer for a same-size replacement: %+v", stale)
	}
	t.Logf("verified %d direct peer bytes matching SHA-256 %x; retry of the same revision rejected its same-size replacement", destination.Len(), digest)
}

func TestWorkspaceDownloadTaskBindingRejectsEscapesAndCanceledAnswers(t *testing.T) {
	d := worktreeTestDaemon(t)
	d.rootCtx = t.Context()
	d.runtimeIndex = map[string]Runtime{"runtime": {ID: "runtime"}}
	d.workspaces = map[string]*workspaceState{"ws1": {runtimeIDs: []string{"runtime"}}}
	root := createTaskDir(t, d.cfg.WorkspacesRoot, "ws1", "task1", nil)
	outside := t.TempDir()
	if err := os.WriteFile(filepath.Join(outside, "private.bin"), []byte{0xf0}, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(root, "escape")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "payload.bin"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(root, "folder"), 0o700); err != nil {
		t.Fatal(err)
	}
	command := protocol.LocalReviewCommand{
		Action: protocol.WorkspaceTransferOffer, WorkspaceID: "ws1", RuntimeID: "runtime", TaskID: "task1",
		ActorID: "actor", FileID: "file", Path: root, RelativePath: "payload.bin",
		WorkspaceTransfer: &protocol.WorkspaceTransferCommand{},
	}
	for _, invalid := range []struct {
		name   string
		change func(*protocol.LocalReviewCommand)
	}{
		{"escape", func(c *protocol.LocalReviewCommand) { c.RelativePath = "escape/private.bin" }},
		{"directory", func(c *protocol.LocalReviewCommand) { c.RelativePath = "folder" }},
		{"task", func(c *protocol.LocalReviewCommand) { c.TaskID = "other-task" }},
		{"revision", func(c *protocol.LocalReviewCommand) { c.SnapshotID = "earlier-revision" }},
	} {
		t.Run(invalid.name, func(t *testing.T) {
			changed := command
			invalid.change(&changed)
			if result := d.runRemoteReview(t.Context(), changed); result.Error == "" || result.WorkspaceTransfer != nil {
				t.Fatal("offer accepted an unavailable source")
			}
		})
	}
	initialDeadline := time.Now().Add(protocol.WorkspaceDownloadLeaseTTL)
	command.WorkspaceTransfer.LeaseExpiresAt = &initialDeadline
	result := d.runRemoteReview(t.Context(), command)
	offer := result.WorkspaceTransfer
	if result.Error != "" || offer == nil || offer.Size != 0 || offer.LeaseExpiresAt == nil {
		t.Fatalf("empty task file offer unavailable: %q", result.Error)
	}
	command.Action = protocol.WorkspaceTransferCancel
	command.WorkspaceTransfer = &protocol.WorkspaceTransferCommand{SessionID: offer.SessionID}
	wrong := command
	wrong.ActorID = "different"
	if result := d.runRemoteReview(t.Context(), wrong); result.Error == "" {
		t.Fatal("different actor canceled the transfer")
	}
	if result := d.runRemoteReview(t.Context(), command); result.Error != "" {
		t.Fatalf("owner could not cancel: %q", result.Error)
	}
	receiver, answer, err := workspacetransfer.NewAnswer(t.Context(), webrtc.Configuration{}, webrtc.SessionDescription{
		Type: webrtc.SDPTypeOffer, SDP: offer.SDP.SDP,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer receiver.Close()
	command.Action = protocol.WorkspaceTransferAnswer
	command.WorkspaceTransfer.SDP = &protocol.MirrorSessionDescription{Type: "answer", SDP: answer.SDP}
	if result := d.runRemoteReview(t.Context(), command); result.Error == "" {
		t.Fatal("canceled session accepted a valid peer answer")
	}
	command.Action = protocol.WorkspaceTransferRenew
	deadline := time.Now().Add(protocol.WorkspaceDownloadLeaseTTL)
	command.WorkspaceTransfer = &protocol.WorkspaceTransferCommand{SessionID: offer.SessionID, LeaseExpiresAt: &deadline}
	if result := d.runRemoteReview(t.Context(), command); result.Error == "" {
		t.Fatal("canceled session accepted a new lease")
	}
}

func workspaceDownloadTestRelay(t *testing.T) func(protocol.LocalReviewCommand) protocol.LocalReviewResult {
	t.Helper()
	return workspaceDownloadTestRelayForRuntime(t, "rt-leader", "owned-transfer-daemon")
}

func workspaceDownloadTestRelayForRuntime(t *testing.T, runtimeID, daemonID string) func(protocol.LocalReviewCommand) protocol.LocalReviewResult {
	t.Helper()
	_, relay := workspaceTransferTestRuntime(t, runtimeID, daemonID)
	return relay
}

func workspaceTransferTestRuntime(t *testing.T, runtimeID, daemonID string) (*Daemon, func(protocol.LocalReviewCommand) protocol.LocalReviewResult) {
	t.Helper()
	t.Setenv("HOME", t.TempDir())
	d, _, cleanup := newLeaderReuseTestDaemon(t)
	t.Cleanup(cleanup)
	claims := make(chan protocol.LocalReviewCommand, 1)
	results := make(chan protocol.LocalReviewResult, 1)
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer owned-parent" {
			http.Error(w, "unauthorized", http.StatusForbidden)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.URL.Path == "/api/me":
			json.NewEncoder(w).Encode(map[string]string{"id": "owned-account"})
		case strings.HasSuffix(r.URL.Path, "/local-reviews/relay/claim"):
			select {
			case command := <-claims:
				json.NewEncoder(w).Encode(protocol.LocalReviewClaim{Command: &command})
			default:
				json.NewEncoder(w).Encode(protocol.LocalReviewClaim{})
			}
		case strings.HasSuffix(r.URL.Path, "/local-reviews/relay/download/result"):
			var result protocol.LocalReviewResult
			if err := json.NewDecoder(r.Body).Decode(&result); err != nil {
				http.Error(w, "invalid result", http.StatusBadRequest)
				return
			}
			results <- result
			w.WriteHeader(http.StatusNoContent)
		default:
			w.Write([]byte(`{}`))
		}
	}))
	t.Cleanup(backend.Close)
	d.client = NewClient(backend.URL)
	d.client.SetToken("owned-parent")
	d.cfg.ServerBaseURL, d.cfg.DaemonID = backend.URL, daemonID
	d.cfg.ProcessServices = []string{"environment"}
	d.environmentProcessActive.Store(true)
	d.cfg.NativeHostBuild = "fixture/commit"
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	d.cfg.NativeHostExecutable, err = filepath.EvalSymlinks(executable)
	if err != nil {
		t.Fatal(err)
	}
	d.cfg.WorkspacesRoot, err = filepath.EvalSymlinks(d.cfg.WorkspacesRoot)
	if err != nil {
		t.Fatal(err)
	}
	d.cfg.NativeVscreenPreferencesPath = filepath.Join(t.TempDir(), "vscreen.json")
	d.localPathLocks = NewLocalPathLocker()
	d.repoCache = &environmentRepoCache{daemon: d}
	if d.findRuntime(runtimeID) == nil {
		d.runtimeIndex[runtimeID] = Runtime{ID: runtimeID}
	}
	d.workspaces["ws-leader"] = &workspaceState{workspaceID: "ws-leader", runtimeIDs: []string{runtimeID}, allowedRepoURLs: map[string]struct{}{}}
	t.Cleanup(func() {
		if d.environmentProcess != nil {
			if err := d.environmentProcess.close(); err != nil {
				t.Error(err)
			}
		}
	})
	return d, func(command protocol.LocalReviewCommand) protocol.LocalReviewResult {
		t.Helper()
		ctx, stop := context.WithTimeout(t.Context(), 20*time.Second)
		defer stop()
		claims <- command
		d.claimLocalReviews(ctx, command.RuntimeID, nil)
		select {
		case result := <-results:
			return result
		default:
			t.Fatalf("runtime failed to relay %q result: %v", command.Action, ctx.Err())
			return protocol.LocalReviewResult{}
		}
	}
}

func restartWorkspaceTransferTestRuntime(t *testing.T, d *Daemon) {
	t.Helper()
	d.environmentProcessMu.Lock()
	previous := d.environmentProcess
	d.environmentProcess = nil
	d.environmentProcessMu.Unlock()
	require.NotNil(t, previous)
	previous.stopRecovery()
	require.NoError(t, previous.process.Close())
	if previous.facts != nil {
		previous.facts.close()
	}
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	replacement, err := d.ensureEnvironmentProcess(ctx)
	require.NoError(t, err)
	require.NotEqual(t, previous.process.PID(), replacement.process.PID())
}
