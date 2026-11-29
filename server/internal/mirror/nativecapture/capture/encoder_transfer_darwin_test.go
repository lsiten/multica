//go:build darwin && cgo && nativeintegration

package capture

import (
	"bytes"
	"context"
	"crypto/sha256"
	"io"
	"os"
	"slices"
	"sync/atomic"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/mirror"
	"github.com/multica-ai/multica/server/internal/workspacetransfer"
	"github.com/stretchr/testify/require"
)

func TestVideoToolboxMirrorDuringWindowedFileTransfer(t *testing.T) {
	for _, route := range []string{"direct", "turn", "constrained-turn"} {
		t.Run(route, func(t *testing.T) {
			for _, mode := range []string{"idle", "transfer"} {
				t.Run(mode, func(t *testing.T) {
					ctx, cancel := context.WithTimeout(t.Context(), 28*time.Second)
					defer cancel()
					candidate := "host"
					var ice mirror.ICEConfig
					var wire *idleMirrorTURNWire
					var bottleneck *mirrorTURNBottleneck
					switch route {
					case "turn":
						ice, wire = newIdleMirrorTURN(t)
						candidate = "relay"
					case "constrained-turn":
						ice, wire, bottleneck = newConstrainedMirrorTURN(t)
						candidate = "relay"
					}
					fixture := openNativeMirrorFixture(t, ctx, ice)
					var transfer *mirrorFixtureTransfer
					if mode == "transfer" {
						transfer = startMirrorFixtureTransfer(t, ctx, ice)
						require.Eventually(t, func() bool {
							return transfer.staged.bytes.Load() >= 256<<10
						}, 5*time.Second, 5*time.Millisecond)
					}
					var beforeRX, beforeTX uint64
					if wire != nil {
						beforeRX, beforeTX = wire.received.Load(), wire.sent.Load()
					}
					var beforeStage int64
					if transfer != nil {
						beforeStage = transfer.staged.bytes.Load()
					}
					frames := uint32(45)
					if bottleneck != nil {
						frames = 75
					}
					measureNativeMirrorFrames(t, ctx, fixture, frames)

					var sampleFileBytes int64
					if transfer != nil {
						afterStage := transfer.staged.bytes.Load()
						sampleFileBytes = afterStage - beforeStage
						require.Greater(t, sampleFileBytes, int64(2<<20), "overlap must span a full 2 MiB receipt boundary")
						require.Less(t, afterStage, transfer.manifest.Size, "file must still be in flight at the end of the mirror sample")
						t.Logf("file bytes staged during the mirror sample=%d, start=%d end=%d", sampleFileBytes, beforeStage, afterStage)
					}
					if wire != nil {
						rx, tx := wire.received.Load()-beforeRX, wire.sent.Load()-beforeTX
						require.Greater(t, min(rx, tx), uint64(sampleFileBytes))
						t.Logf("TURN observation socket bytes in=%d out=%d", rx, tx)
					}
					if bottleneck != nil {
						peakWait := time.Duration(bottleneck.waitNS.Load())
						t.Logf("shared TURN egress %.1f Mbit/s, propagation=%s peak-queue=%s dropped-datagrams=%d",
							float64(mirrorTURNBytesPerSecond*8)/1e6, mirrorTURNPropagation, peakWait, bottleneck.dropped.Load())
						require.Zero(t, bottleneck.errors.Load())
						require.Less(t, peakWait, 90*time.Millisecond, "the shared queue must stay below its saturation delay")
					}
					selected := fixture.runtime.PeerNetworkObservation(fixture.grant.ViewerID)
					require.True(t, selected.Available)
					require.NotNil(t, selected.SelectedPair)
					require.Equal(t, candidate, selected.SelectedPair.Local.CandidateType)
					require.Equal(t, candidate, selected.SelectedPair.Remote.CandidateType)
					if transfer != nil {
						transfer.verify(t, ctx)
					}
				})
			}
		})
	}
}

func measureNativeMirrorFrames(t *testing.T, ctx context.Context, fixture nativeMirrorFixture, frames uint32) {
	t.Helper()
	fed := make(chan error, 1)
	start := time.Now()
	go func() {
		tick := time.NewTicker(time.Second / 30)
		defer tick.Stop()
		for index := uint32(1); index <= frames; index++ {
			if err := fixture.stream.fixtureFrame(index); err != nil {
				fed <- err
				return
			}
			if index < frames {
				select {
				case <-ctx.Done():
					fed <- ctx.Err()
					return
				case <-tick.C:
				}
			}
		}
		fed <- nil
	}()
	first := waitIdleMirror(t, ctx, fixture.units, "first mirror RTP access unit")
	require.True(t, slices.Contains(annexBNALTypes(first.annexB), 5), "first RTP access unit contains an IDR")
	firstFrame := first.arrived.Sub(start)
	end := start.Add(time.Duration(frames)*time.Second/30 + 200*time.Millisecond)
	deadline := time.NewTimer(time.Until(end))
	defer deadline.Stop()
	previous, payloadBytes := first.arrived, len(first.annexB)
	gaps := make([]time.Duration, 0, frames-1)
	for done := false; !done; {
		select {
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		case err := <-fixture.videoError:
			t.Fatal(err)
		case unit := <-fixture.units:
			gaps = append(gaps, unit.arrived.Sub(previous))
			previous, payloadBytes = unit.arrived, payloadBytes+len(unit.annexB)
		case <-deadline.C:
			done = true
		}
	}
	require.NoError(t, waitIdleMirror(t, ctx, fed, "posted native frames"))
	require.GreaterOrEqual(t, len(gaps)+1, int(frames)-3, "RTP access units received from %d native inputs", frames)
	slices.Sort(gaps)
	p95, maxGap := gaps[(len(gaps)*95+99)/100-1], gaps[len(gaps)-1]
	t.Logf("mirror submitted=%d received=%d first-IDR=%s p95-gap=%s max-gap=%s depacketized bytes=%d",
		frames, len(gaps)+1, firstFrame, p95, maxGap, payloadBytes)
	require.Less(t, firstFrame, 750*time.Millisecond)
	require.Less(t, max(maxGap, end.Sub(previous)), 500*time.Millisecond, "gap during active motion")
}

type mirrorFixtureTransfer struct {
	staged   *mirrorFixtureStaging
	manifest workspacetransfer.Manifest
	sent     <-chan error
	received <-chan error
}

type mirrorFixtureStaging struct {
	*os.File
	bytes atomic.Int64
}

func (s *mirrorFixtureStaging) Write(p []byte) (int, error) {
	n, err := s.File.Write(p)
	s.bytes.Add(int64(n))
	return n, err
}

type pacedMirrorFixtureFile struct {
	ctx    context.Context
	source *bytes.Reader
	start  time.Time
	read   int64
}

func (r *pacedMirrorFixtureFile) Read(p []byte) (int, error) {
	const bytesPerSecond = 3 << 20
	n, err := r.source.Read(p)
	r.read += int64(n)
	if delay := time.Until(r.start.Add(time.Duration(r.read) * time.Second / bytesPerSecond)); delay > 0 {
		timer := time.NewTimer(delay)
		defer timer.Stop()
		select {
		case <-timer.C:
		case <-r.ctx.Done():
			return 0, r.ctx.Err()
		}
	}
	return n, err
}

func startMirrorFixtureTransfer(t *testing.T, ctx context.Context, ice mirror.ICEConfig) *mirrorFixtureTransfer {
	t.Helper()
	return startMirrorFixturePayload(t, ctx, ice, bytes.Repeat([]byte{0x08, 0xf4, 0x4b, 0xa6}, 3<<20))
}

func startMirrorFixturePayload(t *testing.T, ctx context.Context, ice mirror.ICEConfig, payload []byte) *mirrorFixtureTransfer {
	t.Helper()
	sender, offer, err := workspacetransfer.NewOffer(ctx, ice.Pion())
	require.NoError(t, err)
	t.Cleanup(func() { _ = sender.Close() })
	receiver, answer, err := workspacetransfer.NewAnswer(ctx, ice.Pion(), offer)
	require.NoError(t, err)
	t.Cleanup(func() { _ = receiver.Close() })
	staging, err := os.CreateTemp(t.TempDir(), "staged-*.bin")
	require.NoError(t, err)
	t.Cleanup(func() { _ = staging.Close() })
	staged := &mirrorFixtureStaging{File: staging}
	manifest := workspacetransfer.Manifest{Size: int64(len(payload)), SHA256: sha256.Sum256(payload)}
	// Pace the source so the file remains active throughout the observation window.
	sent, received := make(chan error, 1), make(chan error, 1)
	require.NoError(t, sender.ApplyAnswer(ctx, answer))
	go func() {
		received <- receiver.ReceiveWindowed(ctx, workspacetransfer.Destination{Manifest: manifest, Writer: staged})
	}()
	go func() {
		source := &pacedMirrorFixtureFile{ctx: ctx, source: bytes.NewReader(payload), start: time.Now()}
		sent <- sender.SendWindowed(ctx, workspacetransfer.Source{Manifest: manifest, Reader: source})
	}()
	return &mirrorFixtureTransfer{staged: staged, manifest: manifest, sent: sent, received: received}
}

func (transfer *mirrorFixtureTransfer) verify(t *testing.T, ctx context.Context) {
	t.Helper()
	require.NoError(t, waitIdleMirror(t, ctx, transfer.sent, "verified sender receipt"))
	require.NoError(t, waitIdleMirror(t, ctx, transfer.received, "closed receiver window"))
	digest := sha256.New()
	n, err := io.Copy(digest, io.NewSectionReader(transfer.staged.File, 0, transfer.manifest.Size+1))
	require.NoError(t, err)
	require.Equal(t, transfer.manifest.Size, n)
	require.Equal(t, transfer.manifest.SHA256[:], digest.Sum(nil))
	t.Logf("file completed: %d staged bytes verified with SHA-256", n)
}
