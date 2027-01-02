package protocol

import (
	"encoding/json"
	"testing"
	"time"
)

func TestMirrorOfferPreferTextCompatibility(t *testing.T) {
	base := MirrorOfferPayload{
		SessionID: "session", WorkspaceID: "ws", RuntimeID: "rt", UserID: "user",
		DaemonID: "daemon", ViewerID: "viewer", VideoProfile: MirrorVideoProfileClear,
		Offer: MirrorSessionDescription{Type: "offer", SDP: "sdp"}, ExpiresAt: time.Now().Add(time.Minute),
	}
	legacyJSON, err := json.Marshal(base)
	if err != nil {
		t.Fatal(err)
	}
	var legacyDecoded map[string]any
	if err := json.Unmarshal(legacyJSON, &legacyDecoded); err != nil {
		t.Fatal(err)
	}
	if _, present := legacyDecoded["prefer_text"]; present {
		t.Fatalf("legacy offer serialized prefer_text: %s", legacyJSON)
	}

	withText := base
	withText.PreferText = true
	raw, err := json.Marshal(withText)
	if err != nil {
		t.Fatal(err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatal(err)
	}
	if decoded["prefer_text"] != true || decoded["video_profile"] != "clear" {
		t.Fatalf("unexpected prefer_text wire shape: %s", raw)
	}
	// Old daemons decode into a struct without PreferText and keep clear profile.
	var oldDaemonView struct {
		VideoProfile string `json:"video_profile"`
	}
	if err := json.Unmarshal(raw, &oldDaemonView); err != nil || oldDaemonView.VideoProfile != MirrorVideoProfileClear {
		t.Fatalf("old daemon fallback broken: %+v err=%v", oldDaemonView, err)
	}
	if err := withText.Validate(); err != nil {
		t.Fatalf("clear+prefer_text rejected: %v", err)
	}

	for _, profile := range []string{"", MirrorVideoProfileAuto, MirrorVideoProfileSmooth, MirrorVideoProfileSaver} {
		invalid := withText
		invalid.VideoProfile = profile
		if err := invalid.Validate(); err == nil {
			t.Fatalf("prefer_text accepted for profile %q", profile)
		}
	}
}

func TestMirrorVideoQualityValidateLevel50(t *testing.T) {
	valid := MirrorVideoQuality{Width: 2560, Height: 1440, FPS: 20, Bitrate: 20_000_000, MaxLevelIDC: 50}
	if err := valid.Validate(); err != nil {
		t.Fatalf("valid level 50 quality rejected: %v", err)
	}
	for _, bad := range []MirrorVideoQuality{
		{Width: 2560, Height: 1442, FPS: 20, Bitrate: 20_000_000, MaxLevelIDC: 50},
		{Width: 2562, Height: 1440, FPS: 20, Bitrate: 20_000_000, MaxLevelIDC: 50},
		{Width: 2559, Height: 1440, FPS: 20, Bitrate: 20_000_000, MaxLevelIDC: 50},
		{Width: 2560, Height: 1440, FPS: 21, Bitrate: 20_000_000, MaxLevelIDC: 50},
		{Width: 2560, Height: 1440, FPS: 20, Bitrate: 20_000_001, MaxLevelIDC: 50},
		{Width: 2560, Height: 1440, FPS: 20, Bitrate: 20_000_000, MaxLevelIDC: 51},
		{Width: 1600, Height: 900, FPS: 30, Bitrate: 20_000_000, MaxLevelIDC: 52},
	} {
		if err := bad.Validate(); err == nil {
			t.Fatalf("out-of-bounds quality accepted: %+v", bad)
		}
	}
	legacy := MirrorVideoQuality{Width: 1600, Height: 900, FPS: 30, Bitrate: 20_000_000, MaxLevelIDC: 40}
	if err := legacy.Validate(); err != nil {
		t.Fatalf("existing level 40 quality rejected: %v", err)
	}
}
