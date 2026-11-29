package mirror

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/multica-ai/multica/server/internal/daemonws"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/pion/rtp/codecs"
	"github.com/pion/webrtc/v4"
	"github.com/stretchr/testify/require"
)

func TestManagedMirrorMediaContinuesDuringDaemonConnectionOverlap(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
	defer cancel()

	provider := &fixtureProvider{}
	runtime := NewRuntimeMirror(nil, time.Hour)
	defer runtime.Close(context.Background())
	capture := NewCaptureHub(provider)
	runtime.SetCaptureHub(capture)
	source := fixtureSource()
	subscription, err := capture.Subscribe(ctx, source)
	require.NoError(t, err)
	defer subscription.Close()

	hub := daemonws.NewHub()
	identity := daemonws.ClientIdentity{DaemonID: "daemon", WorkspaceID: "ws", RuntimeIDs: []string{"runtime"}}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { hub.HandleWebSocket(w, r, identity) }))
	defer server.Close()
	dial := func(count int) (*websocket.Conn, string) {
		t.Helper()
		conn, response, err := websocket.DefaultDialer.DialContext(ctx, "ws"+strings.TrimPrefix(server.URL, "http"), nil)
		require.NoError(t, err)
		t.Cleanup(func() { _ = conn.Close() })
		require.NoError(t, conn.SetReadDeadline(time.Now().Add(4*time.Second)))
		require.Eventually(t, func() bool { return hub.RuntimeConnectionCount("runtime") == count }, time.Second, time.Millisecond)
		return conn, response.Header.Get(protocol.DaemonGenerationHeader)
	}
	owner, generation := dial(1)
	defer owner.Close()
	require.NotEmpty(t, generation)

	viewer, description := videoOffer(t, webrtc.RTPCodecTypeVideo)
	type accessUnit struct {
		data      []byte
		arrival   time.Time
		timestamp uint32
	}
	received := make(chan accessUnit, 120)
	receiveError := make(chan error, 1)
	viewer.OnTrack(func(track *webrtc.TrackRemote, _ *webrtc.RTPReceiver) {
		depacketizer := &codecs.H264Packet{}
		var unit []byte
		for {
			packet, _, err := track.ReadRTP()
			if err != nil {
				return
			}
			payload, err := depacketizer.Unmarshal(packet.Payload)
			if err != nil {
				receiveError <- err
				return
			}
			unit = append(unit, payload...)
			if packet.Marker {
				select {
				case received <- accessUnit{data: unit, arrival: time.Now(), timestamp: packet.Timestamp}:
				case <-ctx.Done():
					return
				}
				unit = nil
			}
		}
	})

	grant := fixtureGrant(source)
	grant.ExpiresAt = time.Now().Add(2 * time.Second)
	initialExpiry := grant.ExpiresAt
	offer := protocol.MirrorOfferPayload{ProtocolVersion: 2, Transport: "video", Source: &grant.Source,
		NativeEpoch: grant.NativeEpoch, SourceGeneration: grant.SourceGeneration, ViewerGrant: &grant,
		DaemonID: "daemon", WorkspaceID: grant.WorkspaceID, RuntimeID: grant.RuntimeID, SessionID: grant.SessionID,
		UserID: grant.UserID, ViewerID: grant.ViewerID, ExpiresAt: initialExpiry,
		Offer: protocol.MirrorSessionDescription{Type: description.Type, SDP: description.SDP}}
	require.True(t, hub.SendManagedMirrorOffer(grant.RuntimeID, generation, offer))
	read := func(event string, payload any) {
		t.Helper()
		var frame protocol.Message
		require.NoError(t, owner.ReadJSON(&frame))
		require.Equal(t, event, frame.Type)
		require.NoError(t, json.Unmarshal(frame.Payload, payload))
	}
	var offered protocol.MirrorOfferPayload
	read(protocol.EventMirrorOffer, &offered)
	answer, err := runtime.AnswerVideo(ctx, grant.ViewerID, SessionDescription{Type: offered.Offer.Type, SDP: offered.Offer.SDP}, ICEConfig{}, source, *offered.ViewerGrant, 1)
	require.NoError(t, err)
	answer.Commit()
	start := time.Now()
	require.NoError(t, viewer.SetRemoteDescription(answer.Pion()))

	const cadence = time.Second / 30
	sample := encodedIDRFixture(t)
	producerStopped := make(chan struct{})
	go func() {
		defer close(producerStopped)
		stream := provider.streams[0]
		ticker := time.NewTicker(cadence)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				select {
				case stream.samples <- EncodedSample{AnnexB: sample, KeyFrame: true, DurationNanos: int64(cadence)}:
				case <-ctx.Done():
					return
				}
			}
		}
	}()
	defer func() { cancel(); <-producerStopped }()

	readUnit := func() accessUnit {
		t.Helper()
		select {
		case unit := <-received:
			require.True(t, bytes.Equal(sample, unit.data), "received H.264 access unit differs from capture")
			return unit
		case err := <-receiveError:
			t.Fatal(err)
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		}
		return accessUnit{}
	}
	first := readUnit()
	previous := first
	frameCount := 1
	maxGap := time.Duration(0)
	var media bytes.Buffer
	media.Write(first.data)
	addFrame := func() {
		t.Helper()
		frame := readUnit()
		require.Positive(t, int32(frame.timestamp-previous.timestamp), "RTP timestamp did not advance")
		maxGap = max(maxGap, frame.arrival.Sub(previous.arrival))
		previous = frame
		frameCount++
		media.Write(frame.data)
	}
	for range 5 {
		addFrame()
	}
	other, otherGeneration := dial(2)
	defer other.Close()
	require.NotEqual(t, generation, otherGeneration)
	overlapFrames := frameCount
	grant.ExpiresAt = time.Now().Add(5 * time.Second)
	require.True(t, hub.SendViewerRenew("daemon", protocol.MirrorViewerRenewPayload{DaemonGeneration: generation, Grant: grant}),
		"renewal did not reach the active original mirror connection")
	var renewed protocol.MirrorViewerRenewPayload
	read(protocol.EventMirrorViewerRenew, &renewed)
	require.True(t, runtime.RenewViewerGrant(grant.ViewerID, renewed.Grant, 1))
	for !previous.arrival.After(initialExpiry.Add(150 * time.Millisecond)) {
		addFrame()
	}
	require.GreaterOrEqual(t, frameCount-overlapFrames, 20)
	require.Less(t, maxGap, time.Second, "received video stalled during connection overlap")

	require.True(t, hub.SendViewerRevoke("daemon", protocol.MirrorViewerRevokePayload{DaemonGeneration: generation,
		WorkspaceID: grant.WorkspaceID, RuntimeID: grant.RuntimeID, SessionID: grant.SessionID, ViewerID: grant.ViewerID, GrantID: grant.GrantID}))
	var revoked protocol.MirrorViewerRevokePayload
	read(protocol.EventMirrorViewerRevoke, &revoked)
	require.True(t, runtime.RevokeViewerGrant(grant.ViewerID, revoked.GrantID, 1))
	require.False(t, runtime.HasViewers())
	require.NoError(t, other.SetReadDeadline(time.Now().Add(30*time.Millisecond)))
	var unexpected protocol.Message
	err = other.ReadJSON(&unexpected)
	var timeout interface{ Timeout() bool }
	require.True(t, errors.As(err, &timeout) && timeout.Timeout(), "replacement received an owner-only frame: %s", unexpected.Type)

	if artifact := os.Getenv("MULTICA_MIRROR_OVERLAP_H264"); artifact != "" {
		require.NoError(t, os.WriteFile(artifact, media.Bytes(), 0600))
	}
	t.Logf("first intact access unit=%s, access units=%d, after overlap=%d, max receive gap=%s, H264 bytes=%d",
		first.arrival.Sub(start), frameCount, frameCount-overlapFrames, maxGap, media.Len())
}
