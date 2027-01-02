package nativecapture

import (
	"context"
	"errors"
	"testing"

	"github.com/multica-ai/multica/server/pkg/protocol"
)

func TestOpenStreamAcceptsOnlyKnownMaxLevelsIncluding50(t *testing.T) {
	binding := protocol.MirrorSourceBinding{
		Resource:    protocol.ResourceKey{BackendIdentity: "https://example.test", WorkspaceID: "ws", RuntimeID: "rt", UID: 501},
		Source:      protocol.MirrorSource{Kind: protocol.MirrorSourcePhysical, SourceID: "display-1"},
		NativeEpoch: "epoch",
		Generation:  "gen",
	}
	source := SourceDescriptor{
		MirrorSourceBinding: binding, DisplayID: 1, Width: 3440, Height: 1440,
		LogicalWidth: 3440, LogicalHeight: 1440, Scale: 1, GeometryRevision: 1,
	}
	c := &Client{epoch: "epoch", streams: make(map[string]*Stream)}
	base := EncodedSelection{Source: source, Width: 2560, Height: 1072, FPS: 20, Bitrate: 20_000_000}

	allowed := base
	allowed.MaxLevelIDC = 50
	if _, err := c.OpenStream(context.Background(), allowed); !errors.Is(err, ErrClosed) {
		t.Fatalf("level 50 selection rejected before IPC open: %v", err)
	}

	for _, level := range []uint32{0, 41, 52} {
		bad := base
		bad.MaxLevelIDC = level
		if _, err := c.OpenStream(context.Background(), bad); !errors.Is(err, ErrProtocol) {
			t.Fatalf("level %d accepted by IPC client: %v", level, err)
		}
	}
}
