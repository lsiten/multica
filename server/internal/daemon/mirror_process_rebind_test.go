package daemon

import (
	"context"
	"encoding/json"
	"image"
	"log/slog"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/mirror"
	"github.com/multica-ai/multica/server/internal/runtimeproc"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/pion/webrtc/v4"
	"github.com/stretchr/testify/require"
)

func TestMirrorProcessRestoresExpiredBindingOnCurrentControlConnection(t *testing.T) {
	root, err := filepath.EvalSymlinks(t.TempDir())
	require.NoError(t, err)
	require.NoError(t, os.Chmod(root, 0700))
	identity, err := runtimeproc.NewIdentity(runtimeproc.Scope{Backend: "http://127.0.0.1:1234", Account: "account", Profile: "profile", DaemonID: "daemon", Service: "mirror"}, "fixture")
	require.NoError(t, err)
	bootstrap, err := runtimeproc.NewBootstrap(root, identity)
	require.NoError(t, err)
	const workspaceID, runtimeID = "workspace", "runtime"
	runtimeMirror := mirror.NewRuntimeMirror(staticMirrorCapturer{image: image.NewRGBA(image.Rect(0, 0, 1, 1))}, time.Hour)
	child := &mirrorProcessService{
		daemon: &Daemon{
			cfg: Config{DaemonID: identity.Scope.DaemonID}, logger: slog.Default(),
			runtimeMirrors: map[string]*mirror.RuntimeMirror{runtimeID: runtimeMirror},
		},
		bootstrap: bootstrap, stop: make(chan struct{}), stopped: make(chan struct{}),
	}
	server, err := runtimeproc.NewService(runtimeproc.Config{
		Bootstrap: bootstrap, Capabilities: []string{"mirror.bind", "mirror.unbind"},
		ReadCapabilities: []string{"mirror.endpoint"}, Handler: child.mutate, ReadHandler: child.read, Ready: child.ready, Shutdown: child.shutdown,
	})
	require.NoError(t, err)
	serve, cancel := context.WithCancel(t.Context())
	serveDone := make(chan error, 1)
	go func() { serveDone <- server.Serve(serve) }()
	t.Cleanup(func() {
		cancel()
		select {
		case <-serveDone:
		case <-time.After(5 * time.Second):
			t.Error("mirror service did not stop")
		}
	})
	var rpc *runtimeproc.Client
	require.Eventually(t, func() bool {
		rpc, err = runtimeproc.Open(t.Context(), root, identity)
		return err == nil
	}, 3*time.Second, 10*time.Millisecond)

	parent := &Daemon{
		cfg:          Config{DaemonID: identity.Scope.DaemonID, ServerBaseURL: identity.Scope.Backend},
		workspaces:   map[string]*workspaceState{workspaceID: {workspaceID: workspaceID, runtimeIDs: []string{runtimeID}}},
		runtimeIndex: map[string]Runtime{runtimeID: {ID: runtimeID}}, vscreenServerGeneration: "server-generation",
	}
	client, err := newMirrorProcessClient(parent, &runtimeproc.Process{Client: rpc}, bootstrap)
	require.NoError(t, err)
	t.Cleanup(func() { client.cancel(); <-client.done })
	const generation mirrorConnectionGeneration = 1
	binding, err := parent.mirrorConnectionBinding(generation)
	require.NoError(t, err)
	active := make(chan protocol.MirrorViewerPayload, 2)
	require.NoError(t, client.bind(t.Context(), binding, func(raw []byte) (*wsOutbound, error) {
		var event protocol.Message
		if err := json.Unmarshal(raw, &event); err != nil {
			return nil, err
		}
		var value protocol.MirrorViewerPayload
		if err := json.Unmarshal(event.Payload, &value); err != nil {
			return nil, err
		}
		if event.Type == protocol.EventMirrorViewer && value.Active {
			active <- value
		}
		return &wsOutbound{}, nil
	}))
	connectMirrorRebindViewer(t, runtimeMirror)
	select {
	case <-active:
	case <-time.After(3 * time.Second):
		t.Fatal("initial viewer activation did not reach the parent")
	}
	child.unbind(uint64(generation))

	select {
	case replayed := <-active:
		require.Equal(t, "viewer-replay", replayed.ViewerID)
		require.True(t, child.daemon.mirrorConnectionCurrent(generation))
	case <-time.After(3 * time.Second):
		t.Fatal("rebind blocked the active-viewer replay on its own event channel")
	}

	client.unbind(uint64(generation))
	require.Error(t, client.rebindMirrorEvents(t.Context(), uint64(generation)))
	require.False(t, child.daemon.mirrorConnectionCurrent(generation))
}

func connectMirrorRebindViewer(t *testing.T, runtimeMirror *mirror.RuntimeMirror) {
	t.Helper()
	browser, err := webrtc.NewPeerConnection(webrtc.Configuration{})
	require.NoError(t, err)
	t.Cleanup(func() { _ = browser.Close() })
	ordered := true
	_, err = browser.CreateDataChannel("mirror", &webrtc.DataChannelInit{Ordered: &ordered})
	require.NoError(t, err)
	offer, err := browser.CreateOffer(nil)
	require.NoError(t, err)
	gathered := webrtc.GatheringCompletePromise(browser)
	require.NoError(t, browser.SetLocalDescription(offer))
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	select {
	case <-gathered:
	case <-ctx.Done():
		t.Fatal("viewer did not gather local candidates")
	}
	answer, err := runtimeMirror.Answer(ctx, "viewer-replay", mirror.SessionDescriptionFromPion(*browser.LocalDescription()), mirror.ICEConfig{})
	require.NoError(t, err)
	require.NoError(t, browser.SetRemoteDescription(answer.Pion()))
	waitForMirrorViewers(t, runtimeMirror, true)
}
