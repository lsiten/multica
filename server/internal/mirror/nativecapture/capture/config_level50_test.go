package capture

import (
	"errors"
	"testing"
)

func TestConfigLevel50Bounds(t *testing.T) {
	valid := Config{DisplayID: 1, Width: 2560, Height: 1440, FPS: 20, Bitrate: 20_000_000, MaxLevelIDC: 50}
	if err := valid.validate(); err != nil {
		t.Fatalf("valid 2560x1440@20 level 50 config rejected: %v", err)
	}
	for _, bad := range []Config{
		{DisplayID: 1, Width: 3840, Height: 2160, FPS: 10, Bitrate: 20_000_000, MaxLevelIDC: 50}, // exceeds level 5.0 frame size even at low frame rates
		{DisplayID: 1, Width: 2560, Height: 1440, FPS: 45, Bitrate: 20_000_000, MaxLevelIDC: 50}, // exceeds level 5.0 MB/s
		{DisplayID: 1, Width: 4096, Height: 2160, FPS: 30, Bitrate: 20_000_000, MaxLevelIDC: 50}, // exceeds level 5.0 MB/s
		{DisplayID: 1, Width: 2560, Height: 1440, FPS: 20, Bitrate: 20_000_000, MaxLevelIDC: 52},
		{DisplayID: 1, Width: 2560, Height: 1440, FPS: 20, Bitrate: 20_000_000, MaxLevelIDC: 40},
	} {
		if err := bad.validate(); !errors.Is(err, ErrConfig) {
			t.Fatalf("invalid config accepted: %+v err=%v", bad, err)
		}
	}
}
