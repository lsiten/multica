package mirror

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/pion/webrtc/v4"
)

func TestNegotiateVideoQualityPreferTextBoundsAndFallback(t *testing.T) {
	base := fixtureSource()
	base.Width, base.Height, base.FPS, base.Bitrate = 2560, 1072, 30, 20_000_000
	base.PreferText = true

	got := negotiateVideoQuality(base, 50)
	if got.Width != 2560 || got.Height != 1072 || got.FPS != 20 || got.Bitrate != 20_000_000 || got.MaxLevelIDC != 50 {
		t.Fatalf("level 50 prefer_text quality = %+v", got)
	}
	if err := got.videoQuality().Validate(); err != nil {
		t.Fatalf("negotiated level 50 quality failed validation: %v", err)
	}

	higher := negotiateVideoQuality(base, 52)
	if higher.MaxLevelIDC != 50 || higher.FPS != 20 || higher.Width > 2560 || higher.Height > 1440 {
		t.Fatalf("level 52 did not stay capped at level 50 text profile: %+v", higher)
	}

	for _, level := range []uint8{31, 40} {
		fallback := negotiateVideoQuality(base, level)
		wantWidth, wantHeight, wantBitrate := 1600, 670, 20_000_000
		wantLevel := uint8(40)
		if level == 31 {
			wantWidth, wantHeight, wantBitrate, wantLevel = 1280, 536, 14_000_000, 31
		}
		if fallback.Width != wantWidth || fallback.Height != wantHeight || fallback.FPS != 30 || fallback.Bitrate != wantBitrate || fallback.MaxLevelIDC != wantLevel {
			t.Fatalf("fallback at level %d = %+v", level, fallback)
		}
	}

	legacyViewer := base
	legacyViewer.PreferText = false
	legacyQuality := negotiateVideoQuality(legacyViewer, 50)
	if legacyQuality.MaxLevelIDC != 40 || legacyQuality.FPS != 30 || legacyQuality.Width > 1600 || legacyQuality.Height > 900 {
		t.Fatalf("existing viewer changed on level 50 SDP: %+v", legacyQuality)
	}
}

func TestVideoPreferTextFallbackSharesTheClearEncoder(t *testing.T) {
	provider := &fixtureProvider{}
	hub := NewCaptureHub(provider)
	source := fixtureSource()
	source.Height, source.Bitrate = 670, 20_000_000
	clear, err := hub.Subscribe(t.Context(), negotiateVideoQuality(source, 40))
	if err != nil {
		t.Fatal(err)
	}
	defer clear.Close()

	source.Width, source.Height, source.PreferText = 2560, 1072, true
	fallback, err := hub.Subscribe(t.Context(), negotiateVideoQuality(source, 40))
	if err != nil {
		t.Fatal(err)
	}
	defer fallback.Close()
	if len(provider.streams) != 1 {
		t.Fatal("text fallback opened a duplicate clear encoder")
	}
	hd, err := hub.Subscribe(t.Context(), negotiateVideoQuality(source, 50))
	if err != nil {
		t.Fatal(err)
	}
	defer hd.Close()
	if len(provider.streams) != 2 {
		t.Fatal("a higher-resolution viewer reused the clear encoder")
	}
}

func TestAnswerVideoPreferTextSelectsLevel50OnlyWhenOfferSupportsIt(t *testing.T) {
	for _, tc := range []struct {
		name        string
		fmtp        string
		preferText  bool
		wantLevel   uint8
		wantMaxSide int
	}{
		{"level5_text", "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42c032", true, 50, 2560},
		{"level5_default_viewer", "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42c032", false, 40, 1600},
		{"level4_text_fallback", "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42c028", true, 40, 1600},
		{"level31_text_fallback", "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f", true, 31, 1280},
	} {
		t.Run(tc.name, func(t *testing.T) {
			browser, err := newVideoPeerConnection(ICEConfig{}, tc.fmtp)
			if err != nil {
				t.Fatal(err)
			}
			defer browser.Close()
			if _, err := browser.AddTransceiverFromKind(webrtc.RTPCodecTypeVideo, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionRecvonly}); err != nil {
				t.Fatal(err)
			}
			offer, err := browser.CreateOffer(nil)
			if err != nil {
				t.Fatal(err)
			}
			if err := browser.SetLocalDescription(offer); err != nil {
				t.Fatal(err)
			}
			if browser.LocalDescription() == nil {
				t.Fatal("missing local description")
			}
			m := NewRuntimeMirror(nil, time.Hour)
			defer m.Close(context.Background())
			m.SetCaptureHub(NewCaptureHub(&fixtureProvider{}))
			source := fixtureSource()
			source.Width, source.Height, source.FPS, source.Bitrate = 2560, 1072, 30, 20_000_000
			source.PreferText = tc.preferText
			n, err := m.AnswerVideo(context.Background(), "viewer", SessionDescriptionFromPion(*browser.LocalDescription()), ICEConfig{}, source, fixtureGrant(source), 1)
			if err != nil {
				t.Fatal(err)
			}
			defer n.Abandon()
			if n.VideoQuality == nil || n.VideoQuality.MaxLevelIDC != tc.wantLevel {
				t.Fatalf("quality = %+v, want level %d", n.VideoQuality, tc.wantLevel)
			}
			if tc.wantLevel == 50 && (n.VideoQuality.FPS != 20 || n.VideoQuality.Bitrate > 20_000_000 || n.VideoQuality.Width > tc.wantMaxSide) {
				t.Fatalf("level 50 quality out of text bounds: %+v", n.VideoQuality)
			}
			if !strings.Contains(n.SDP, "profile-level-id=42") {
				t.Fatalf("answer lost constrained baseline profile: %s", n.SDP)
			}
		})
	}
}
