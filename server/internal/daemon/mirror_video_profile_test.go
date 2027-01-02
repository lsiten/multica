package daemon

import (
	"testing"

	"github.com/multica-ai/multica/server/internal/mirror/nativecapture"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

func TestMirrorVideoSelectionPreferText(t *testing.T) {
	source := nativecapture.SourceDescriptor{DisplayID: 1, Width: 3440, Height: 1440, LogicalWidth: 3440, LogicalHeight: 1440, Scale: 1, GeometryRevision: 1}
	source.Source = protocol.MirrorSource{Kind: protocol.MirrorSourcePhysical, SourceID: "display-1"}

	clearOnly := mirrorVideoSelection(source, protocol.MirrorVideoProfileClear, false)
	if clearOnly.Width > 1600 || clearOnly.Height > 900 || clearOnly.FPS != 30 || clearOnly.PreferText {
		t.Fatalf("clear selection changed: %+v", clearOnly)
	}

	text := mirrorVideoSelection(source, protocol.MirrorVideoProfileClear, true)
	if text.Width != 2560 || text.Height != 1072 || text.Width%2 != 0 || text.Height%2 != 0 || text.Bitrate != 20_000_000 || !text.PreferText {
		t.Fatalf("3440x1440 prefer_text selection = %+v", text)
	}

	for _, tc := range []struct {
		width, height uint32
	}{
		{2560, 1440}, {3440, 1440}, {3001, 2001}, {1280, 720},
	} {
		src := source
		src.Width, src.Height = tc.width, tc.height
		selection := mirrorVideoSelection(src, protocol.MirrorVideoProfileClear, true)
		if selection.Width > 2560 || selection.Height > 1440 || selection.Width < 2 || selection.Height < 2 || selection.Width%2 != 0 || selection.Height%2 != 0 {
			t.Fatalf("source %dx%d produced out-of-bounds dimensions %dx%d", tc.width, tc.height, selection.Width, selection.Height)
		}
	}

	nonClear := mirrorVideoSelection(source, protocol.MirrorVideoProfileSmooth, true)
	if nonClear.PreferText {
		t.Fatalf("prefer_text leaked into non-clear profile: %+v", nonClear)
	}
}
