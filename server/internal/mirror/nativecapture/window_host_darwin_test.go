//go:build darwin

package nativecapture

import (
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/pkg/protocol"
)

func TestWindowEnumerationIsOptInAndBestEffort(t *testing.T) {
	displays := windowTestDisplays()
	reads := 0
	var enumerationErr error
	windows := []Window{windowTestSnapshot()}
	host := &captureHost{
		displays: displayInventory{state: func() uint64 { return 0 }, enumerate: func() ([]Display, error) { return displays, nil }},
		windowSnapshots: windowInventory{
			enumerate: func() ([]Window, error) { reads++; return windows, enumerationErr },
			now:       time.Now, maxAge: time.Second,
		},
		windows: make(windowCatalog),
	}
	catalog := make(sourceCatalog)
	request := Request{Operation: "sources", Resource: windowTestResource()}
	response := handleCaptureRequest(host, catalog, "epoch", request, Response{})
	if response.Error != "" || len(response.Sources) != 1 || reads != 0 {
		t.Fatalf("default source query enumerated windows: response=%+v reads=%d", response, reads)
	}

	enumerationErr = errors.New("synthetic unavailable")
	request.IncludeWindows = true
	response = handleCaptureRequest(host, catalog, "epoch", request, Response{})
	if response.Error != "" || len(response.Sources) != 1 || response.Sources[0].Source.Kind == protocol.MirrorSourceWindow || reads != 1 {
		t.Fatalf("window failure hid displays: response=%+v reads=%d", response, reads)
	}

	enumerationErr = nil
	response = handleCaptureRequest(host, catalog, "epoch", request, Response{})
	if response.Error != "" || len(response.Sources) != 2 || reads != 2 || response.Sources[1].Source.Kind != protocol.MirrorSourceWindow {
		t.Fatalf("explicit window catalog failed: response=%+v reads=%d", response, reads)
	}

	request.IncludeWindows = false
	response = handleCaptureRequest(host, catalog, "epoch", request, Response{})
	if response.Error != "" || len(response.Sources) != 1 || reads != 2 {
		t.Fatalf("display query stopped being display-only: response=%+v reads=%d", response, reads)
	}

	request.Operation = "start_capture"
	request.Capture = &CaptureOptions{
		StreamID: strings.Repeat("1", 32),
		Source:   protocol.MirrorSource{Kind: protocol.MirrorSourceWindow, SourceID: windowIdentityPrefix + strings.Repeat("2", 64)},
	}
	response = handleCaptureRequest(host, catalog, "epoch", request, Response{})
	if response.Error != ErrUnavailable.Error() || response.Capture != nil || reads != 3 {
		t.Fatalf("window start did not explicitly enumerate and reject stale identity: response=%+v reads=%d", response, reads)
	}
}
