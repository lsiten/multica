//go:build darwin && cgo && nativeintegration && browserintegration

package capture

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/mirror"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/stretchr/testify/require"
)

type mirrorBrowserTransferResult struct {
	FirstPresentedAt int64   `json:"firstPresentedAt"`
	Presented        int     `json:"presented"`
	Decoded          int     `json:"decoded"`
	Width            int     `json:"width"`
	Height           int     `json:"height"`
	MaxFrameGapMS    float64 `json:"maxFrameGapMs"`
	AnswerBytes      int     `json:"answerBytes"`
	SignalingBytes   int     `json:"signalingBytes"`
	SignalingCalls   int     `json:"signalingCalls"`
	LocalCandidate   string  `json:"localCandidate"`
	RemoteCandidate  string  `json:"remoteCandidate"`
	State            string  `json:"state"`
}

func TestBrowserPresentsVideoToolboxFramesDuringConstrainedTURNTransfer(t *testing.T) {
	dir := os.Getenv("MULTICA_MIRROR_EVIDENCE_DIR")
	require.NotEmpty(t, dir)
	require.FileExists(t, filepath.Join(dir, "client.js"))
	ctx, cancel := context.WithTimeout(t.Context(), 80*time.Second)
	defer cancel()
	ice, wire, link := newConstrainedMirrorTURN(t)
	runtime := mirror.NewRuntimeMirror(nil, time.Minute)
	t.Cleanup(func() { require.NoError(t, runtime.Close(context.Background())) })
	provider := idleEncoderProvider{opened: make(chan *Stream, 1)}
	runtime.SetCaptureHub(mirror.NewCaptureHub(provider))

	mux := http.NewServeMux()
	mux.HandleFunc("GET /", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = io.WriteString(w, `<!doctype html><meta charset="utf-8"><title>Multica constrained mirror test</title><video autoplay muted playsinline style="display:block;width:80vw;max-width:960px"></video><output></output><script type="module" src="/client.js"></script>`)
	})
	mux.HandleFunc("GET /client.js", func(w http.ResponseWriter, r *http.Request) {
		http.ServeFile(w, r, filepath.Join(dir, "client.js"))
	})
	const mirrorAPI = "/api/runtimes/runtime/mirror"
	iceResponse := map[string]any{"ice_servers": ice.Pion().ICEServers, "turn_configured": true, "ice_transport_policy": "relay"}
	mux.HandleFunc("GET "+mirrorAPI+"/config", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(iceResponse)
	})
	var viewerSession atomic.Value
	mux.HandleFunc("POST "+mirrorAPI+"/sessions", func(w http.ResponseWriter, r *http.Request) {
		var request struct {
			ViewerID string                    `json:"viewer_id"`
			Offer    mirror.SessionDescription `json:"offer"`
		}
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 128<<10)).Decode(&request); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		selection := nativeMirrorFixtureSource()
		grant := protocol.MirrorViewerGrant{
			GrantID: "grant", SessionID: "session", UserID: "user", ViewerID: request.ViewerID,
			WorkspaceID: selection.Binding.Resource.WorkspaceID, RuntimeID: selection.Binding.Resource.RuntimeID,
			NativeEpoch: selection.Binding.NativeEpoch, SourceGeneration: selection.Binding.Generation, Source: selection.Binding.Source,
			ExpiresAt: time.Now().Add(90 * time.Second),
		}
		answer, err := runtime.AnswerVideo(r.Context(), request.ViewerID, request.Offer, ice, selection, grant, 1)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		answer.Commit()
		offered := map[string]any{
			"id": grant.SessionID, "workspace_id": grant.WorkspaceID, "runtime_id": grant.RuntimeID,
			"user_id": grant.UserID, "viewer_id": grant.ViewerID, "daemon_id": "fixture-daemon",
			"created_at": time.Now(), "expires_at": grant.ExpiresAt, "state": "offered",
			"ice_config": iceResponse, "viewer_grant": grant,
		}
		answered := make(map[string]any, len(offered)+1)
		for key, value := range offered {
			answered[key] = value
		}
		answered["state"], answered["answer"] = "answered", answer.SessionDescription
		viewerSession.Store(answered)
		w.WriteHeader(http.StatusCreated)
		_ = json.NewEncoder(w).Encode(offered)
	})
	mux.HandleFunc("GET "+mirrorAPI+"/sessions/session", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(viewerSession.Load())
	})
	mux.HandleFunc("POST "+mirrorAPI+"/sessions/session/renew", func(w http.ResponseWriter, _ *http.Request) {
		session, _ := viewerSession.Load().(map[string]any)
		_ = json.NewEncoder(w).Encode(session["viewer_grant"])
	})
	var sampleFinished atomic.Bool
	mux.HandleFunc("GET /sample", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(sampleFinished.Load())
	})
	result := make(chan mirrorBrowserTransferResult, 1)
	mux.HandleFunc("POST /result", func(w http.ResponseWriter, r *http.Request) {
		var value mirrorBrowserTransferResult
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&value); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		select {
		case result <- value:
			w.WriteHeader(http.StatusNoContent)
		default:
			w.WriteHeader(http.StatusConflict)
		}
	})
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)
	require.NoError(t, os.WriteFile(filepath.Join(dir, "url.txt"), []byte(server.URL), 0o600))

	stream := waitIdleMirror(t, ctx, provider.opened, "browser video attachment")
	transfer := startMirrorFixtureTransfer(t, ctx, ice)
	require.Eventually(t, func() bool { return transfer.staged.bytes.Load() >= 256<<10 }, 5*time.Second, 5*time.Millisecond)

	beforeStage := transfer.staged.bytes.Load()
	beforeRX, beforeTX := wire.received.Load(), wire.sent.Load()
	start := time.Now()
	const frames uint32 = 75
	for index := uint32(1); index <= frames; index++ {
		require.NoError(t, stream.fixtureFrame(index))
		if next := time.Until(start.Add(time.Duration(index) * time.Second / 30)); next > 0 {
			time.Sleep(next)
		}
	}
	time.Sleep(200 * time.Millisecond)
	sampleFinished.Store(true)
	fileBytes := transfer.staged.bytes.Load() - beforeStage
	rx, tx := wire.received.Load()-beforeRX, wire.sent.Load()-beforeTX
	require.Greater(t, fileBytes, int64(2<<20))
	require.Greater(t, min(rx, tx), uint64(fileBytes))
	t.Logf("file staging during H264 input: %d bytes, TURN input/output: %d/%d bytes, peak queue %s, drops %d",
		fileBytes, rx, tx, time.Duration(link.waitNS.Load()), link.dropped.Load())

	presented := waitIdleMirror(t, ctx, result, "browser compositor evidence")
	body, err := json.Marshal(presented)
	require.NoError(t, err)
	t.Logf("browser result: %s, first frame after initial input %d ms", body, presented.FirstPresentedAt-start.UnixMilli())
	require.Equal(t, "streaming", presented.State)
	require.Equal(t, "relay", presented.LocalCandidate)
	require.Equal(t, "relay", presented.RemoteCandidate)
	require.Equal(t, 960, presented.Width)
	require.Equal(t, 540, presented.Height)
	require.GreaterOrEqual(t, presented.Presented, 65)
	require.GreaterOrEqual(t, presented.Decoded, 65)
	require.Positive(t, presented.AnswerBytes)
	require.Less(t, presented.AnswerBytes, 4096)
	require.GreaterOrEqual(t, presented.SignalingCalls, 3)
	require.LessOrEqual(t, presented.SignalingCalls, 4)
	require.Greater(t, presented.SignalingBytes, presented.AnswerBytes)
	require.Less(t, presented.SignalingBytes, 8192)
	require.GreaterOrEqual(t, presented.FirstPresentedAt-start.UnixMilli(), int64(0))
	require.Less(t, presented.FirstPresentedAt-start.UnixMilli(), int64(1000))
	require.Less(t, presented.MaxFrameGapMS, 500.0)
	transfer.verify(t, ctx)
}
