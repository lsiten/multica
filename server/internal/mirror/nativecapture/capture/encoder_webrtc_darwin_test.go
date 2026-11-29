//go:build darwin && cgo && nativeintegration

package capture

import (
	"context"
	"fmt"
	"net"
	"slices"
	"sync/atomic"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/mirror"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/pion/rtp/codecs"
	"github.com/pion/turn/v5"
	"github.com/pion/webrtc/v4"
	"github.com/stretchr/testify/require"
)

type idleEncoderProvider struct {
	opened chan *Stream
}

func (p idleEncoderProvider) Open(_ context.Context, source mirror.EncodedSource) (mirror.EncodedStream, error) {
	stream, err := newEncoderFixture(Config{
		DisplayID: source.DisplayID, Width: uint32(source.Width), Height: uint32(source.Height),
		FPS: uint32(source.FPS), Bitrate: uint32(source.Bitrate), MaxLevelIDC: uint32(source.MaxLevelIDC),
	})
	if err != nil {
		return nil, err
	}
	p.opened <- stream
	return idleEncoderStream{stream: stream}, nil
}

type idleEncoderStream struct {
	stream *Stream
}

func (s idleEncoderStream) Next(ctx context.Context) (mirror.EncodedSample, error) {
	sample, err := s.stream.Next(ctx)
	return mirror.EncodedSample(sample), err
}

func (s idleEncoderStream) ForceKeyframe() error { return s.stream.ForceKeyframe(context.Background()) }
func (s idleEncoderStream) Close() error         { return s.stream.Close(context.Background()) }

func TestVideoToolboxIdleKeyframeTraversesMirrorPeer(t *testing.T) {
	t.Run("direct", func(t *testing.T) {
		verifyIdleKeyframeTraversesMirrorPeer(t, mirror.ICEConfig{}, nil)
	})
	t.Run("turn", func(t *testing.T) {
		ice, wire := newIdleMirrorTURN(t)
		verifyIdleKeyframeTraversesMirrorPeer(t, ice, wire)
	})
}

func verifyIdleKeyframeTraversesMirrorPeer(t *testing.T, ice mirror.ICEConfig, wire *idleMirrorTURNWire) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 12*time.Second)
	defer cancel()
	fixture := openNativeMirrorFixture(t, ctx, ice)
	stream, units, runtime, grant := fixture.stream, fixture.units, fixture.runtime, fixture.grant
	channel, closed := fixture.channel, fixture.closed
	require.NoError(t, stream.fixtureFrame(1))
	initial := waitIdleMirror(t, ctx, units, "initial RTP access unit")
	require.True(t, slices.Contains(annexBNALTypes(initial.annexB), 5))
	select {
	case <-units:
		t.Fatal("idle fixture produced unsolicited RTP video")
	case <-time.After(150 * time.Millisecond):
	}
	observed := runtime.PeerNetworkObservation(grant.ViewerID)
	require.True(t, observed.Available)
	require.NotNil(t, observed.SelectedPair)
	candidate := "host"
	var beforeRX, beforeTX uint64
	if wire != nil {
		candidate = "relay"
		beforeRX, beforeTX = wire.received.Load(), wire.sent.Load()
	}
	require.Equal(t, candidate, observed.SelectedPair.Local.CandidateType)
	require.Equal(t, candidate, observed.SelectedPair.Remote.CandidateType)
	replies := make(chan string, 1)
	channel.OnMessage(func(message webrtc.DataChannelMessage) {
		if message.IsString && string(message.Data) == "mirror:playback-ack:1" {
			select {
			case replies <- string(message.Data):
			default:
			}
		}
	})
	probeSent := time.Now()
	require.NoError(t, channel.SendText("mirror:playback-probe:1"))
	require.Equal(t, "mirror:playback-ack:1", waitIdleMirror(t, ctx, replies, "quiet playback probe acknowledgment"))
	t.Logf("quiet playback probe answered over %s WebRTC in %s", candidate, time.Since(probeSent))
	if wire != nil {
		probeRX, probeTX := wire.received.Load()-beforeRX, wire.sent.Load()-beforeTX
		require.Positive(t, probeRX)
		require.Positive(t, probeTX)
		t.Logf("TURN playback probe window: received %d and sent %d socket bytes including overhead", probeRX, probeTX)
		beforeRX, beforeTX = wire.received.Load(), wire.sent.Load()
	}
	sent := time.Now()
	require.NoError(t, channel.SendText("mirror:request-keyframe"))
	recovery := waitIdleMirror(t, ctx, units, "recovery RTP access unit")
	require.True(t, slices.Contains(annexBNALTypes(recovery.annexB), 5))
	require.NotEqual(t, initial.timestamp, recovery.timestamp)
	t.Logf("one frame input, recovery IDR arrived over %s WebRTC in %s (%d depacketized media bytes)", candidate, time.Since(sent), len(recovery.annexB))
	if wire != nil {
		mediaBytes := uint64(len(recovery.annexB))
		require.Eventually(t, func() bool {
			return wire.received.Load()-beforeRX > mediaBytes && wire.sent.Load()-beforeTX > mediaBytes
		}, time.Second, time.Millisecond)
		deltaRX, deltaTX := wire.received.Load()-beforeRX, wire.sent.Load()-beforeTX
		t.Logf("TURN recovery window: received %d and sent %d socket bytes including overhead", deltaRX, deltaTX)
	}
	require.True(t, runtime.RevokeViewerGrant(grant.ViewerID, grant.GrantID, 1))
	waitIdleMirror(t, ctx, closed, "closed revoked viewer")
}

type nativeMirrorAccessUnit struct {
	timestamp uint32
	annexB    []byte
	arrived   time.Time
}

type nativeMirrorFixture struct {
	runtime    *mirror.RuntimeMirror
	grant      protocol.MirrorViewerGrant
	stream     *Stream
	channel    *webrtc.DataChannel
	closed     <-chan struct{}
	units      <-chan nativeMirrorAccessUnit
	videoError <-chan error
}

func openNativeMirrorFixture(t *testing.T, ctx context.Context, ice mirror.ICEConfig) nativeMirrorFixture {
	t.Helper()
	encoder := idleEncoderProvider{opened: make(chan *Stream, 1)}
	runtime := mirror.NewRuntimeMirror(nil, time.Hour)
	t.Cleanup(func() { require.NoError(t, runtime.Close(context.Background())) })
	runtime.SetCaptureHub(mirror.NewCaptureHub(encoder))
	attached := make(chan struct{}, 1)
	runtime.SetViewerStateHook(func(change mirror.ViewerStateChange) {
		if change.Active {
			select {
			case attached <- struct{}{}:
			default:
			}
		}
	}, 1)

	pc, err := webrtc.NewPeerConnection(ice.Pion())
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, pc.Close()) })
	_, err = pc.AddTransceiverFromKind(webrtc.RTPCodecTypeVideo, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionRecvonly})
	require.NoError(t, err)
	channel, err := pc.CreateDataChannel("mirror-metadata", nil)
	require.NoError(t, err)
	ready, closed := make(chan struct{}), make(chan struct{})
	channel.OnOpen(func() { close(ready) })
	channel.OnClose(func() { close(closed) })

	units := make(chan nativeMirrorAccessUnit, 4)
	videoError := make(chan error, 1)
	pc.OnTrack(func(track *webrtc.TrackRemote, _ *webrtc.RTPReceiver) {
		var depacketizer codecs.H264Packet
		var annex []byte
		var seq uint16
		var timestamp uint32
		var seen, active, damaged, complete bool
		for {
			packet, _, err := track.ReadRTP()
			if err != nil {
				select {
				case videoError <- fmt.Errorf("read mirror RTP: %w", err):
				case <-ctx.Done():
				}
				return
			}
			distance := int16(packet.SequenceNumber - seq)
			if seen && distance <= 0 {
				continue
			}
			gap := seen && distance != 1
			seq, seen = packet.SequenceNumber, true
			if len(packet.Payload) == 0 {
				damaged = damaged || gap
				continue
			}
			if !active || timestamp != packet.Timestamp {
				active, timestamp, damaged, complete = true, packet.Timestamp, gap, false
				depacketizer, annex = codecs.H264Packet{}, nil
			}
			damaged = damaged || gap
			if damaged || complete {
				continue
			}
			payload, err := depacketizer.Unmarshal(packet.Payload)
			if err != nil {
				videoError <- fmt.Errorf("RTP sequence %d, padding=%t, payload bytes=%d: %w", packet.SequenceNumber, packet.Padding, len(packet.Payload), err)
				return
			}
			annex = append(annex, payload...)
			if packet.Marker {
				complete = true
				select {
				case units <- nativeMirrorAccessUnit{timestamp: packet.Timestamp, annexB: annex, arrived: time.Now()}:
				case <-ctx.Done():
					return
				}
			}
		}
	})
	offer, err := pc.CreateOffer(nil)
	require.NoError(t, err)
	gathered := webrtc.GatheringCompletePromise(pc)
	require.NoError(t, pc.SetLocalDescription(offer))
	waitIdleMirror(t, ctx, gathered, "gathered offer")
	source := nativeMirrorFixtureSource()
	grant := protocol.MirrorViewerGrant{
		GrantID: "grant", SessionID: "session", UserID: "user", ViewerID: "viewer",
		WorkspaceID: source.Binding.Resource.WorkspaceID, RuntimeID: source.Binding.Resource.RuntimeID,
		NativeEpoch: source.Binding.NativeEpoch, SourceGeneration: source.Binding.Generation, Source: source.Binding.Source,
		ExpiresAt: time.Now().Add(30 * time.Second),
	}
	answer, err := runtime.AnswerVideo(ctx, grant.ViewerID, mirror.SessionDescriptionFromPion(*pc.LocalDescription()), ice, source, grant, 1)
	require.NoError(t, err)
	answer.Commit()
	require.NoError(t, pc.SetRemoteDescription(answer.Pion()))
	waitIdleMirror(t, ctx, ready, "open metadata channel")
	waitIdleMirror(t, ctx, attached, "attached viewer")
	stream := waitIdleMirror(t, ctx, encoder.opened, "native encoder")
	return nativeMirrorFixture{runtime: runtime, grant: grant, stream: stream, channel: channel, closed: closed, units: units, videoError: videoError}
}

func nativeMirrorFixtureSource() mirror.EncodedSource {
	return mirror.EncodedSource{
		Binding: protocol.MirrorSourceBinding{
			Resource:    protocol.ResourceKey{BackendIdentity: "https://example.test", WorkspaceID: "workspace", RuntimeID: "runtime", UID: 501},
			Source:      protocol.MirrorSource{Kind: protocol.MirrorSourcePhysical, SourceID: "fixture"},
			NativeEpoch: "epoch", Generation: "source-generation",
		},
		DisplayID: 1, Width: 960, Height: 540, FPS: 30, Bitrate: 1_800_000, MaxLevelIDC: 31, GeometryRevision: 1,
	}
}

type idleMirrorTURNWire struct {
	net.PacketConn
	received, sent atomic.Uint64
}

func (w *idleMirrorTURNWire) ReadFrom(p []byte) (int, net.Addr, error) {
	n, addr, err := w.PacketConn.ReadFrom(p)
	w.received.Add(uint64(n))
	return n, addr, err
}

func (w *idleMirrorTURNWire) WriteTo(p []byte, addr net.Addr) (int, error) {
	n, err := w.PacketConn.WriteTo(p, addr)
	w.sent.Add(uint64(n))
	return n, err
}

func newIdleMirrorTURN(t *testing.T) (mirror.ICEConfig, *idleMirrorTURNWire) {
	t.Helper()
	return openIdleMirrorTURN(t, nil)
}

func openIdleMirrorTURN(t *testing.T, wrap func(*idleMirrorTURNWire) net.PacketConn) (mirror.ICEConfig, *idleMirrorTURNWire) {
	t.Helper()
	listener, err := net.ListenPacket("udp4", "127.0.0.1:0")
	require.NoError(t, err)
	t.Cleanup(func() { _ = listener.Close() })
	wire := &idleMirrorTURNWire{PacketConn: listener}
	var packetConn net.PacketConn = wire
	if wrap != nil {
		packetConn = wrap(wire)
	}
	const realm, user, password = "mirror-encoder-test", "fixture-user", "fixture-password"
	server, err := turn.NewServer(turn.ServerConfig{
		Realm: realm,
		AuthHandler: func(request *turn.RequestAttributes) (string, []byte, bool) {
			if request.Username != user || request.Realm != realm {
				return "", nil, false
			}
			return user, turn.GenerateAuthKey(user, realm, password), true
		},
		PacketConnConfigs: []turn.PacketConnConfig{{
			PacketConn: packetConn,
			RelayAddressGenerator: &turn.RelayAddressGeneratorStatic{
				RelayAddress: net.IPv4(127, 0, 0, 1), Address: "127.0.0.1",
			},
		}},
	})
	require.NoError(t, err)
	t.Cleanup(func() { _ = server.Close() })
	return mirror.ICEConfig{
		TURNServers:  []string{"turn:" + listener.LocalAddr().String() + "?transport=udp"},
		TURNUsername: user, TURNCredential: password, TransportPolicy: "relay",
	}, wire
}

func waitIdleMirror[T any](t *testing.T, ctx context.Context, result <-chan T, phase string) T {
	t.Helper()
	select {
	case value := <-result:
		return value
	case <-ctx.Done():
		t.Fatalf("waiting for %s: %v", phase, ctx.Err())
		var zero T
		return zero
	}
}
