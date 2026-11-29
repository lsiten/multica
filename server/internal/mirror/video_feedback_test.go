package mirror

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/pion/webrtc/v4"
)

func TestVideoMetadataPlaybackProbeEchoesForLiveViewer(t *testing.T) {
	mirror := NewRuntimeMirror(nil, time.Hour)
	t.Cleanup(func() { _ = mirror.Close(context.Background()) })
	mirror.SetCaptureHub(NewCaptureHub(&fixtureProvider{}))
	source := fixtureSource()
	metadata := make(chan VideoFrameMetadata, 1)
	replies := make(chan string, 1)
	pc, offer, channel := videoOfferWithMetadata(t, webrtc.RTPCodecTypeVideo, func(message webrtc.DataChannelMessage) {
		if !message.IsString {
			return
		}
		var wire VideoFrameMetadata
		if json.Unmarshal(message.Data, &wire) == nil {
			select {
			case metadata <- wire:
			default:
			}
		} else {
			select {
			case replies <- string(message.Data):
			default:
			}
		}
	})
	grant := fixtureGrant(source)
	answer, err := mirror.AnswerVideo(t.Context(), grant.ViewerID, offer, ICEConfig{}, source, grant, 1)
	if err != nil {
		t.Fatal(err)
	}
	answer.Commit()
	if err := pc.SetRemoteDescription(answer.Pion()); err != nil {
		t.Fatal(err)
	}
	select {
	case announced := <-metadata:
		if !announced.PlaybackProbe {
			t.Fatal("viewer did not advertise playback probes")
		}
	case <-time.After(time.Second):
		t.Fatal("no video metadata received")
	}
	if err := channel.SendText("mirror:playback-probe:0"); err != nil {
		t.Fatal(err)
	}
	if err := channel.SendText("mirror:playback-probe:42"); err != nil {
		t.Fatal(err)
	}
	select {
	case reply := <-replies:
		if reply != "mirror:playback-ack:42" {
			t.Fatalf("playback reply = %q", reply)
		}
	case <-time.After(time.Second):
		t.Fatal("no probe reply received")
	}
}

func TestVideoMetadataFeedbackForcesKeyframeForActiveViewerOnly(t *testing.T) {
	provider := &fixtureProvider{}
	hub := NewCaptureHub(provider)
	mirror := NewRuntimeMirror(nil, time.Hour)
	t.Cleanup(func() {
		if err := mirror.Close(context.Background()); err != nil {
			t.Error(err)
		}
	})
	mirror.SetCaptureHub(hub)
	source := fixtureSource()
	// Keep the encoder observable when the viewer is revoked, as an AI observer
	// can outlive any individual viewer.
	observer, err := hub.Subscribe(t.Context(), source)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := observer.Close(); err != nil {
			t.Error(err)
		}
	})
	fixture := provider.streams[0]

	metadata := make(chan struct{}, 1)
	pc, offer, channel := videoOfferWithMetadata(t, webrtc.RTPCodecTypeVideo, func(message webrtc.DataChannelMessage) {
		if message.IsString {
			select {
			case metadata <- struct{}{}:
			default:
			}
		}
	})
	closed := make(chan struct{})
	channel.OnClose(func() { close(closed) })
	grant := fixtureGrant(source)
	answer, err := mirror.AnswerVideo(t.Context(), grant.ViewerID, offer, ICEConfig{}, source, grant, 1)
	if err != nil {
		t.Fatal(err)
	}
	answer.Commit()
	if err := pc.SetRemoteDescription(answer.Pion()); err != nil {
		t.Fatal(err)
	}
	select {
	case <-metadata:
	case <-time.After(time.Second):
		t.Fatal("no metadata on the viewer's SCTP channel")
	}
	waitFor(t, mirror.HasViewers)
	if got := fixture.requests.Load(); got != 1 {
		t.Fatalf("shared viewer startup requested %d keyframes", got)
	}
	fixture.samples <- EncodedSample{AnnexB: encodedIDRFixture(t), KeyFrame: true, DurationNanos: int64(time.Second / 30)}
	readSample(t, observer)

	if err := channel.SendText("mirror:request-keyframe "); err != nil {
		t.Fatal(err)
	}
	if err := channel.Send([]byte("mirror:request-keyframe")); err != nil {
		t.Fatal(err)
	}
	requireEncoderRequests(t, answer.peer.pc, channel, fixture, 2, 1)

	if err := channel.SendText("mirror:request-keyframe"); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { return fixture.requests.Load() == 2 })
	for range 5 {
		if err := channel.SendText("mirror:request-keyframe"); err != nil {
			t.Fatal(err)
		}
	}
	requireEncoderRequests(t, answer.peer.pc, channel, fixture, 9, 2)

	if !mirror.RevokeViewerGrant(grant.ViewerID, grant.GrantID, 1) {
		t.Fatal("viewer grant was not revoked")
	}
	select {
	case <-closed:
	case <-time.After(time.Second):
		t.Fatal("revoked viewer metadata channel remained open")
	}
	if err := channel.SendText("mirror:request-keyframe"); err == nil {
		t.Fatal("revoked viewer could still write feedback")
	}
	if got := fixture.requests.Load(); got != 2 || fixture.closed.Load() {
		t.Fatalf("revocation disturbed shared capture: encoder requests=%d closed=%t", got, fixture.closed.Load())
	}
	t.Log("ordered SCTP text requested one encoder keyframe; binary, altered, burst and revoked feedback did not reach the encoder")
}

func requireEncoderRequests(t *testing.T, pc *webrtc.PeerConnection, channel *webrtc.DataChannel, fixture *encodedFixture, delivered uint32, want int32) {
	t.Helper()
	// The receiver handles messages serially. An ignored sentinel received after
	// the requests proves all previous callbacks on this channel have returned.
	if err := channel.SendText("mirror:feedback-probe"); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool {
		for _, sample := range pc.GetStats() {
			if stats, ok := sample.(webrtc.DataChannelStats); ok && stats.Label == channel.Label() && stats.MessagesReceived >= delivered+1 {
				return true
			}
		}
		return false
	})
	if got := fixture.requests.Load(); got != want {
		t.Fatalf("encoder keyframe requests = %d, want %d", got, want)
	}
}
