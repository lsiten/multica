//go:build darwin && cgo && nativeintegration

package capture

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"
)

func TestVideoToolboxIdleKeyframeWithoutAnotherInput(t *testing.T) {
	stream, err := newEncoderFixture(Config{DisplayID: 1, Width: 320, Height: 180, FPS: 30, Bitrate: 1000000})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := stream.Close(context.Background()); err != nil {
			t.Error(err)
		}
	})
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	if err := stream.fixtureFrame(1); err != nil {
		t.Fatal(err)
	}
	initial, err := stream.Next(ctx)
	if err != nil || !initial.KeyFrame {
		t.Fatalf("first frame was not an IDR: %v", err)
	}
	if err := stream.ForceKeyframe(ctx); err != nil {
		t.Fatal(err)
	}
	replayed, err := stream.Next(ctx)
	if err != nil {
		t.Fatalf("idle encoder did not produce another frame: %v", err)
	}
	types := annexBNALTypes(replayed.AnnexB)
	if !replayed.KeyFrame || replayed.PTSNanos <= initial.PTSNanos || !slices.Contains(types, 5) {
		t.Fatalf("idle encoder did not produce a new Annex-B IDR: keyframe=%v types=%v PTS=%d after %d", replayed.KeyFrame, types, replayed.PTSNanos, initial.PTSNanos)
	}
	stats, err := stream.Stats()
	if err != nil || stats.RetainedInput != 1 || stats.PendingInput != 0 {
		t.Fatalf("idle retention = %+v, %v", stats, err)
	}
	if err := stream.fixtureFrame(2); err != nil {
		t.Fatal(err)
	}
	fresh, err := stream.Next(ctx)
	if err != nil || fresh.PTSNanos <= replayed.PTSNanos {
		t.Fatalf("fresh input overlapped the recovery PTS: %d after %d, %v", fresh.PTSNanos, replayed.PTSNanos, err)
	}
	t.Logf("VideoToolbox produced a %d-byte idle IDR, then accepted a fresh frame at a later PTS", len(replayed.AnnexB))
}

func annexBNALTypes(annex []byte) []uint8 {
	var types []uint8
	for i := 0; i+4 < len(annex); i++ {
		if annex[i] == 0 && annex[i+1] == 0 && annex[i+2] == 0 && annex[i+3] == 1 {
			types = append(types, annex[i+4]&31)
		}
	}
	return types
}

func TestVideoToolboxSyntheticEncode(t *testing.T) {
	encodeSynthetic(t, Config{DisplayID: 1, Width: 1600, Height: 900, FPS: 30, Bitrate: 4000000, MaxLevelIDC: 40})
}

func TestVideoToolboxTextQuality(t *testing.T) {
	for name, height := range map[string]uint32{"ultrawide": 1072, "wide": 1440} {
		t.Run(name, func(t *testing.T) {
			root := os.Getenv("MULTICA_VSCREEN_SMOKE_EVIDENCE")
			if root == "" {
				root = t.TempDir()
			}
			dir := filepath.Join(root, "encoder-text-"+name)
			if err := os.MkdirAll(dir, 0700); err != nil {
				t.Fatal(err)
			}
			t.Setenv("MULTICA_VSCREEN_SMOKE_EVIDENCE", dir)
			encodeSynthetic(t, Config{DisplayID: 1, Width: 2560, Height: height, FPS: 20, Bitrate: 20_000_000, MaxLevelIDC: 50})
		})
	}
}

func TestVideoToolboxNegotiated720p(t *testing.T) {
	evidence := os.Getenv("MULTICA_VSCREEN_SMOKE_EVIDENCE")
	if evidence == "" {
		t.Fatal("explicit evidence directory required")
	}
	directory := filepath.Join(evidence, "encoder-720p")
	if err := os.MkdirAll(directory, 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("MULTICA_VSCREEN_SMOKE_EVIDENCE", directory)
	encodeSynthetic(t, Config{DisplayID: 1, Width: 1280, Height: 720, FPS: 30, Bitrate: 4000000, MaxLevelIDC: 31})
}
func encodeSynthetic(t *testing.T, config Config) {
	// Given: synthesized task-owned BGRA buffers, with no display or screen recording.
	evidence := os.Getenv("MULTICA_VSCREEN_SMOKE_EVIDENCE")
	if evidence == "" {
		t.Fatal("explicit evidence directory required")
	}
	stream, err := newEncoderFixture(config)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	defer func() {
		if err := stream.Close(context.WithoutCancel(ctx)); err != nil {
			t.Error(err)
		}
	}()
	type receipt struct {
		Index    uint32  `json:"index"`
		PTS      int64   `json:"pts_ns"`
		Duration int64   `json:"duration_ns"`
		Keyframe bool    `json:"keyframe"`
		Bytes    int     `json:"bytes"`
		NALTypes []uint8 `json:"nal_types"`
	}
	receipts := make([]receipt, 0, 6)
	var encoded []byte
	// When: encode six independent inputs, explicitly forcing another IDR midway.
	for index := uint32(0); index < 6; index++ {
		if index == 3 {
			if err := stream.ForceKeyframe(ctx); err != nil {
				t.Fatal(err)
			}
		}
		if err := stream.fixtureFrame(index); err != nil {
			t.Fatal(err)
		}
		sample, err := stream.Next(ctx)
		if err != nil {
			t.Fatal(err)
		}
		types := annexBNALTypes(sample.AnnexB)
		receipt := receipt{index, sample.PTSNanos, sample.DurationNanos, sample.KeyFrame, len(sample.AnnexB), types}
		receipts = append(receipts, receipt)
		encoded = append(encoded, sample.AnnexB...)
		// Then: true Annex-B, monotonic PTS, and parameter sets preceding each requested IDR.
		if len(types) == 0 || sample.DurationNanos <= 0 || (index > 0 && sample.PTSNanos <= receipts[index-1].PTS) {
			t.Fatalf("invalid sample %+v", receipt)
		}
		if index == 0 || index == 3 {
			if !sample.KeyFrame || len(types) < 3 || types[0] != 7 || types[1] != 8 || types[len(types)-1] != 5 {
				t.Fatalf("missing SPS/PPS/IDR %+v", receipt)
			}
		}
	}
	body, err := json.MarshalIndent(receipts, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(evidence, "task-9-encoder-synthetic.json"), body, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(evidence, "task-9-encoder-synthetic.h264"), encoded, 0600); err != nil {
		t.Fatal(err)
	}
	stats, err := stream.Stats()
	if err != nil {
		t.Fatal(err)
	}
	if stats.PeakInFlight > 2 || stats.PeakQueued > 3 || stats.RetainedInput > 1 {
		t.Fatalf("unbounded buffers %+v", stats)
	}
	statsJSON, err := json.MarshalIndent(stats, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(evidence, "task-9-encoder-stats.json"), statsJSON, 0600); err != nil {
		t.Fatal(err)
	}
	if err := stream.Close(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := stream.Next(ctx); err != ErrClosed {
		t.Fatalf("closed encoder yielded %v", err)
	}
}

func TestVideoToolboxBoundedBurstAndClose(t *testing.T) {
	// Given: a synthetic source and a stalled consumer.
	evidence := os.Getenv("MULTICA_VSCREEN_SMOKE_EVIDENCE")
	if evidence == "" {
		t.Fatal("explicit evidence directory required")
	}
	stream, err := newEncoderFixture(Config{DisplayID: 1, Width: 320, Height: 180, FPS: 30, Bitrate: 1000000})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	defer func() {
		if err := stream.Close(context.WithoutCancel(ctx)); err != nil {
			t.Error(err)
		}
	}()
	// When: a burst replaces pending buffers without reading encoded output.
	for index := uint32(0); index < 200; index++ {
		if err := stream.fixtureFrame(index); err != nil {
			t.Fatal(err)
		}
	}
	var stats Stats
	for {
		if err := ctx.Err(); err != nil {
			t.Fatal(err)
		}
		stats, err = stream.Stats()
		if err != nil {
			t.Fatal(err)
		}
		if stats.PendingInput == 0 && stats.InFlight == 0 {
			break
		}
	}
	// Then: both raw and encoded residency stay bounded, with actual drops observable.
	if stats.PeakInFlight > 2 || stats.PeakQueued > 3 || stats.RetainedInput > 1 || stats.DroppedInput+stats.DroppedOutput == 0 {
		t.Fatalf("invalid buffer residency %+v", stats)
	}
	body, err := json.MarshalIndent(stats, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(evidence, "task-4-native-buffer-burst.json"), body, 0600); err != nil {
		t.Fatal(err)
	}
	if err := stream.Close(ctx); err != nil {
		t.Fatal(err)
	}
	if err := stream.ForceKeyframe(ctx); err != ErrClosed {
		t.Fatalf("closed native session remained writable: %v", err)
	}
}

func TestCaptureDeniedPermissionNeverStartsStream(t *testing.T) {
	// Given: explicitly verify this machine has not granted recording consent.
	granted, err := PermissionGranted()
	if err != nil {
		t.Fatal(err)
	}
	if granted {
		t.Fatal("denial fixture requires permission denied; no capture attempted")
	}
	// When
	stream, err := Open(context.Background(), Config{DisplayID: 999999, Width: 1600, Height: 900, FPS: 30, Bitrate: 4000000})
	// Then: refusal occurs before display lookup or stream creation.
	if stream != nil || err != ErrPermission {
		t.Fatalf("stream=%v error=%v", stream, err)
	}
	evidence := os.Getenv("MULTICA_VSCREEN_SMOKE_EVIDENCE")
	if evidence == "" {
		t.Fatal("explicit evidence directory required")
	}
	if err := os.WriteFile(filepath.Join(evidence, "task-4-native-permission.json"), []byte("{\"screen_recording\":false,\"open_error\":\"permission_denied\",\"stream_created\":false}\n"), 0600); err != nil {
		t.Fatal(err)
	}
}
