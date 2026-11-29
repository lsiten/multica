package nativecapture

import (
	"errors"
	"testing"

	"github.com/multica-ai/multica/server/pkg/protocol"
)

func TestDisplayInventorySharesEnumerationUntilTopologyChanges(t *testing.T) {
	var revision uint64
	var reads int
	display := Display{ID: 8, UUID: "original", Width: 1920, Height: 1080, Scale: 2}
	inventory := displayInventory{
		state: func() uint64 { return revision },
		enumerate: func() ([]Display, error) {
			reads++
			return []Display{display}, nil
		},
	}
	original := SourceDescriptor{
		MirrorSourceBinding: protocol.MirrorSourceBinding{
			Source: protocol.MirrorSource{SourceID: "display:original"},
		},
		DisplayID: display.ID, Width: display.Width, Height: display.Height, Scale: display.Scale,
	}

	for range 30 {
		displays, err := inventory.current()
		if err != nil || !sourcePresent(displays, original) {
			t.Fatalf("unchanged display invalidated: %v", err)
		}
	}
	if reads != 1 {
		t.Fatalf("30 unchanged samples made %d display enumerations, want one", reads)
	}

	revision = 3
	if displays, err := inventory.current(); !errors.Is(err, errDisplayReconfiguring) || displays != nil || reads != 1 {
		t.Fatalf("configuration in progress returned %v, err %v, enumerations %d", displays, err, reads)
	}

	revision = 4
	display.Width = 2560
	displays, err := inventory.current()
	if err != nil || reads != 2 || sourcePresent(displays, original) {
		t.Fatalf("changed geometry accepted the original binding: %v, err %v, enumerations %d", displays, err, reads)
	}

	revision = 8
	display.Width = original.Width
	display.UUID = "replacement"
	displays, err = inventory.current()
	if err != nil || reads != 3 || sourcePresent(displays, original) {
		t.Fatalf("replacement reused old display identity: %v, err %v, enumerations %d", displays, err, reads)
	}
}

func TestDisplayInventoryDiscardsScanAcrossConfigurationChange(t *testing.T) {
	var revision uint64
	var reads int
	inventory := displayInventory{
		state: func() uint64 { return revision },
		enumerate: func() ([]Display, error) {
			reads++
			if reads == 1 {
				revision = 4
				return []Display{{ID: 8, Width: 1920}}, nil
			}
			return []Display{{ID: 8, Width: 2560}}, nil
		},
	}

	if displays, err := inventory.current(); !errors.Is(err, errDisplayReconfiguring) || displays != nil {
		t.Fatalf("published a snapshot taken during a configuration change: %v, err %v", displays, err)
	}
	displays, err := inventory.current()
	if err != nil || len(displays) != 1 || displays[0].Width != 2560 || reads != 2 {
		t.Fatalf("next read did not load the settled geometry: %v, err %v, enumerations %d", displays, err, reads)
	}
}
