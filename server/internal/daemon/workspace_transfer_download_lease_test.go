package daemon

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"testing/synctest"
	"time"

	"github.com/multica-ai/multica/server/internal/workspacetransfer"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/pion/webrtc/v4"
)

type workspaceDownloadStalledReceiver struct {
	firstFrame chan []byte
	release    <-chan struct{}
}

func (w workspaceDownloadStalledReceiver) Write(p []byte) (int, error) {
	select {
	case w.firstFrame <- bytes.Clone(p):
	default:
	}
	<-w.release
	return 0, context.Canceled
}

func TestWorkspaceDownloadLeaseClosesActivePeer(t *testing.T) {
	d := worktreeTestDaemon(t)
	d.rootCtx = t.Context()
	d.runtimeIndex = map[string]Runtime{"runtime": {ID: "runtime"}}
	d.workspaces = map[string]*workspaceState{"ws1": {runtimeIDs: []string{"runtime"}}}
	root := createTaskDir(t, d.cfg.WorkspacesRoot, "ws1", "task1", nil)
	content := bytes.Repeat([]byte{0x00, 0xff, 0x80, 0x41}, 2<<20)
	if err := os.WriteFile(filepath.Join(root, "payload.bin"), content, 0o600); err != nil {
		t.Fatal(err)
	}
	ctx, stop := context.WithTimeout(t.Context(), 12*time.Second)
	defer stop()
	deadline := time.Now().Add(3 * time.Second)
	command := protocol.LocalReviewCommand{
		Action: protocol.WorkspaceTransferOffer, WorkspaceID: "ws1", RuntimeID: "runtime", TaskID: "task1",
		ActorID: "actor", FileID: "file", Path: root, RelativePath: "payload.bin",
		WorkspaceTransfer: &protocol.WorkspaceTransferCommand{LeaseExpiresAt: &deadline},
	}
	result := d.runRemoteReview(ctx, command)
	offer := result.WorkspaceTransfer
	if result.Error != "" || offer == nil || offer.LeaseExpiresAt == nil {
		t.Fatalf("could not offer a leased stream: %q", result.Error)
	}
	d.workspaceDownloads.mu.Lock()
	session := d.workspaceDownloads.sessions[offer.SessionID]
	d.workspaceDownloads.mu.Unlock()
	if session == nil {
		t.Fatal("leased offer expired before the peer could answer")
	}
	receiver, answer, err := workspacetransfer.NewAnswer(ctx, webrtc.Configuration{}, webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: offer.SDP.SDP})
	if err != nil {
		t.Fatal(err)
	}
	defer receiver.Close()
	command.Action = protocol.WorkspaceTransferAnswer
	command.WorkspaceTransfer = &protocol.WorkspaceTransferCommand{SessionID: offer.SessionID, SDP: &protocol.MirrorSessionDescription{Type: "answer", SDP: answer.SDP}}
	if result := d.runRemoteReview(ctx, command); result.Error != "" {
		t.Fatalf("could not answer a leased stream: %q", result.Error)
	}
	firstFrame := make(chan []byte, 1)
	release := make(chan struct{})
	received := make(chan error, 1)
	go func() {
		received <- receiver.Receive(ctx, workspacetransfer.Destination{
			Manifest: workspacetransfer.Manifest{Size: int64(len(content)), SHA256: sha256.Sum256(content)},
			Writer:   workspaceDownloadStalledReceiver{firstFrame: firstFrame, release: release},
		})
	}()
	defer func() {
		close(release)
		stop()
		<-received
	}()
	var transferred int
	select {
	case frame := <-firstFrame:
		if len(frame) == 0 || !bytes.HasPrefix(content, frame) {
			t.Fatal("peer did not receive the start of the expected binary payload")
		}
		transferred = len(frame)
	case <-ctx.Done():
		t.Fatal("peer did not start receiving before the lease expired")
	}
	select {
	case <-session.done:
		if time.Now().Before(deadline) {
			t.Fatal("sender closed before the lease expired")
		}
		select {
		case err := <-received:
			received <- err
			t.Fatalf("receiver finished while intentionally stalled: %v", err)
		default:
		}
	case <-ctx.Done():
		t.Fatal("expired lease did not close the active sender")
	}
	t.Logf("sender closed at lease expiry after delivering a %d-byte binary frame while waiting on a stalled peer", transferred)
}

func TestWorkspaceDownloadLeaseOnlyExtendsLiveAnsweredExactSession(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		const id = "leased-download"
		scope := workspaceDownloadScope{workspace: "workspace", runtime: "runtime", resource: "resource", actor: "actor", fileID: "file", root: "/root", path: "/root", relativePath: "file.bin"}
		life, cancel := context.WithCancel(t.Context())
		session := &workspaceDownload{scope: scope, life: life, cancel: cancel, done: make(chan struct{}), answer: make(chan webrtc.SessionDescription, 1), expiresAt: time.Now().Add(workspaceDownloadOfferTTL)}
		var downloads workspaceDownloads
		if !downloads.reserve(id, session) {
			t.Fatal("could not register the test download")
		}
		defer downloads.finish(id, session)
		initial := time.Now().Add(10 * time.Second)
		downloads.mu.Lock()
		downloads.armLease(session, initial)
		downloads.mu.Unlock()
		if err := downloads.renew(t.Context(), scope, id, initial.Add(time.Minute)); !errors.Is(err, errWorkspaceDownloadSession) {
			t.Fatalf("unanswered session renewed: %v", err)
		}
		if err := downloads.answer(scope, id, webrtc.SessionDescription{}); err != nil {
			t.Fatal(err)
		}
		wrong := scope
		wrong.relativePath = "renamed.bin"
		if err := downloads.renew(t.Context(), wrong, id, initial.Add(time.Minute)); !errors.Is(err, errWorkspaceDownloadSession) {
			t.Fatalf("new file path renewed the original session: %v", err)
		}
		if err := downloads.renew(t.Context(), scope, id, time.Now().Add(-time.Second)); !errors.Is(err, errWorkspaceDownloadSession) {
			t.Fatalf("stale renewal extended the lease: %v", err)
		}
		start := time.Now()
		if err := downloads.renew(t.Context(), scope, id, start.Add(3*time.Minute)); err != nil {
			t.Fatal(err)
		}
		<-time.After(time.Until(initial) + time.Millisecond)
		synctest.Wait()
		if life.Err() != nil {
			t.Fatal("original timer canceled a renewed stream")
		}
		select {
		case <-life.Done():
			if got := time.Since(start); got != protocol.WorkspaceDownloadLeaseTTL {
				t.Fatalf("stream canceled after %v, want %v", got, protocol.WorkspaceDownloadLeaseTTL)
			}
		case <-time.After(protocol.WorkspaceDownloadLeaseTTL):
			t.Fatal("stream survived the maximum lease lifetime")
		}
		if err := downloads.renew(t.Context(), scope, id, time.Now().Add(time.Minute)); !errors.Is(err, errWorkspaceDownloadSession) {
			t.Fatalf("expired stream was revived: %v", err)
		}
	})
}
