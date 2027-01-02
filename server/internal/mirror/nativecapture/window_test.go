package nativecapture

import (
	"errors"
	"io"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/pkg/protocol"
)

func windowTestResource() protocol.ResourceKey {
	return protocol.ResourceKey{BackendIdentity: "https://example.test", WorkspaceID: "ws", RuntimeID: "rt", UID: uint32(os.Getuid())}
}

func windowTestDisplays() []Display {
	return []Display{{
		ID: 7, UUID: "display-7", Name: "Display", Main: true,
		LogicalWidth: 1440, LogicalHeight: 900, Width: 2880, Height: 1800, Scale: 2,
	}}
}

func windowTestSnapshot() Window {
	return Window{
		ID: 42, ProcessID: 900, DisplayID: 7, X: 100, Y: 120,
		LogicalWidth: 800, LogicalHeight: 600, Scale: 2,
		Title: "Document", ApplicationName: "Editor", BundleIdentifier: "example.editor",
		OnScreen: true, RegularApplication: true, Shareable: true,
	}
}

func projectWindowTestCatalog(t *testing.T, catalog windowCatalog, displays []Display) SourceDescriptor {
	t.Helper()
	sources, err := catalog.project(windowTestResource(), "epoch")
	if err != nil || len(sources) != 1 {
		t.Fatalf("projected sources=%v err=%v", sources, err)
	}
	return sources[0]
}

func TestWindowCatalogIdentityAndGeometryLifecycle(t *testing.T) {
	displays := windowTestDisplays()
	catalog := make(windowCatalog)
	original := windowTestSnapshot()
	catalog.refresh([]Window{original}, displays)
	initial := projectWindowTestCatalog(t, catalog, displays)
	if !validWindowSource(initial.Source) || initial.Primary || initial.DisplayID != 7 ||
		initial.Resource.DisplayID != 7 || initial.Width != 1600 || initial.Height != 1200 {
		t.Fatalf("unsafe window projection: %+v", initial)
	}

	moved := original
	moved.X, moved.Y = 240, 180
	catalog.refresh([]Window{moved}, displays)
	afterMove := projectWindowTestCatalog(t, catalog, displays)
	if afterMove.Source != initial.Source || afterMove.Generation != initial.Generation ||
		afterMove.GeometryRevision != initial.GeometryRevision || afterMove.X != 240 || afterMove.Y != 180 {
		t.Fatalf("same-display move changed identity or geometry revision: before=%+v after=%+v", initial, afterMove)
	}
	if !windowSourcePresent([]Window{moved}, displays, initial, original) {
		t.Fatal("same-display move invalidated the active window")
	}
	if _, ok := catalog.authorizedWindow(initial); ok {
		t.Fatal("stale moved descriptor authorized a new capture")
	}

	resized := moved
	resized.LogicalWidth, resized.LogicalHeight = 820, 610
	catalog.refresh([]Window{resized}, displays)
	afterResize := projectWindowTestCatalog(t, catalog, displays)
	if afterResize.Source != initial.Source || afterResize.Generation != initial.Generation ||
		afterResize.GeometryRevision != initial.GeometryRevision+1 {
		t.Fatalf("resize did not advance only geometry revision: %+v", afterResize)
	}
	if _, ok := catalog.authorizedWindow(afterMove); ok {
		t.Fatal("stale geometry authorized capture")
	}
	if windowSourcePresent([]Window{resized}, displays, afterMove, moved) {
		t.Fatal("active capture survived a resize without rebuilding")
	}

	replaced := resized
	replaced.ProcessID++
	catalog.refresh([]Window{replaced}, displays)
	afterReplace := projectWindowTestCatalog(t, catalog, displays)
	if afterReplace.Source == afterResize.Source || afterReplace.Generation == afterResize.Generation ||
		afterReplace.GeometryRevision != 1 {
		t.Fatalf("window replacement reused identity: %+v", afterReplace)
	}
	if _, ok := catalog.authorizedWindow(afterResize); ok {
		t.Fatal("replaced window accepted its old identity")
	}
	if windowSourcePresent([]Window{replaced}, displays, afterResize, resized) {
		t.Fatal("replacement process inherited the active capture")
	}

	catalog.refresh(nil, displays)
	if sources, _ := catalog.project(windowTestResource(), "epoch"); len(sources) != 0 {
		t.Fatalf("closed window remained in catalog: %v", sources)
	}
	catalog.refresh([]Window{resized}, displays)
	reappeared := projectWindowTestCatalog(t, catalog, displays)
	if reappeared.Source == afterReplace.Source || reappeared.Generation == afterReplace.Generation {
		t.Fatal("reappearing native ID reused a retired identity")
	}

	forged := reappeared
	forged.Source.SourceID = "window:42"
	if _, ok := catalog.authorizedWindow(forged); ok || validWindowSource(forged.Source) {
		t.Fatal("viewer-supplied numeric window identity was accepted")
	}
	if windowSourcePresent(nil, displays, reappeared, resized) {
		t.Fatal("missing window fell back to its display")
	}
}

func TestWindowCatalogRejectsIneligibleWindows(t *testing.T) {
	displays := windowTestDisplays()
	tests := map[string]func(*Window){
		"background":       func(w *Window) { w.Hidden = true },
		"offscreen":        func(w *Window) { w.OnScreen = false },
		"non-regular app":  func(w *Window) { w.RegularApplication = false },
		"desktop panel":    func(w *Window) { w.Layer = 5 },
		"system panel":     func(w *Window) { w.BundleIdentifier = "com.apple.dock" },
		"tiny":             func(w *Window) { w.LogicalWidth = 63 },
		"not shareable":    func(w *Window) { w.Shareable = false },
		"missing display":  func(w *Window) { w.DisplayID = 99 },
		"wrong scale":      func(w *Window) { w.Scale = 1 },
		"missing process":  func(w *Window) { w.ProcessID = 0 },
		"capture helper":   func(w *Window) { w.ProcessID = uint32(os.Getpid()) },
		"zero native ID":   func(w *Window) { w.ID = 0 },
		"invalid geometry": func(w *Window) { w.LogicalHeight = 0 },
		"x out of bounds":  func(w *Window) { w.X = -32769 },
		"y out of bounds":  func(w *Window) { w.Y = 32769 },
	}
	for name, mutate := range tests {
		t.Run(name, func(t *testing.T) {
			window := windowTestSnapshot()
			mutate(&window)
			if _, ok := normalizeWindow(window, displays); ok {
				t.Fatalf("ineligible window accepted: %+v", window)
			}
		})
	}
}

func TestCombinedSourcesPrioritizesDisplaysAndCapsAt64(t *testing.T) {
	displays := []Display{
		{ID: 2, UUID: "two", LogicalWidth: 1000, LogicalHeight: 800, Width: 1000, Height: 800, Scale: 1},
		{ID: 1, UUID: "one", LogicalWidth: 1000, LogicalHeight: 800, Width: 1000, Height: 800, Scale: 1},
	}
	displayCatalog := make(sourceCatalog)
	displayCatalog.refresh(displays, "epoch")
	displaySources, err := displayCatalog.project(windowTestResource())
	if err != nil {
		t.Fatal(err)
	}
	windowCatalog := make(windowCatalog)
	windows := make([]Window, 100)
	base := windowTestSnapshot()
	base.DisplayID, base.Scale = 1, 1
	for index := range windows {
		windows[index] = base
		windows[index].ID = uint32(index + 1)
	}
	windowCatalog.refresh(windows, displays)
	windowSources, err := windowCatalog.project(windowTestResource(), "epoch")
	if err != nil {
		t.Fatal(err)
	}
	combined := combinedSources(displaySources, windowSources)
	if len(combined) != 64 || combined[0].Source.SourceID != "display:one" || combined[1].Source.SourceID != "display:two" {
		t.Fatalf("display priority or cap violated: len=%d first=%v", len(combined), combined[:min(3, len(combined))])
	}
	for index, source := range combined {
		if index < 2 && source.Source.Kind == protocol.MirrorSourceWindow || index >= 2 && source.Source.Kind != protocol.MirrorSourceWindow || source.Source.Kind == protocol.MirrorSourceWindow && source.Primary {
			t.Fatalf("invalid combined source at %d: %+v", index, source)
		}
	}
}

func TestWindowInventoryBoundsNativeEnumeration(t *testing.T) {
	now := time.Unix(100, 0)
	reads := 0
	inventory := windowInventory{
		enumerate: func() ([]Window, error) { reads++; return nil, nil },
		now:       func() time.Time { return now }, maxAge: time.Second,
	}
	_, _ = inventory.current(false)
	_, _ = inventory.current(false)
	if reads != 1 {
		t.Fatalf("cache performed %d scans, want one", reads)
	}
	now = now.Add(time.Second)
	_, _ = inventory.current(false)
	_, _ = inventory.current(true)
	if reads != 3 {
		t.Fatalf("expiry/force performed %d total scans, want three", reads)
	}
}

func TestClientValidatesWindowSourceCatalog(t *testing.T) {
	displays := windowTestDisplays()
	windows := make(windowCatalog)
	windows.refresh([]Window{windowTestSnapshot()}, displays)
	windowSource := projectWindowTestCatalog(t, windows, displays)
	moved := windowSource
	moved.X, moved.Y, moved.Name = 55, 60, "Updated title"
	if !matchesCaptureSource(moved, windowSource) {
		t.Fatal("moving a window or changing its title invalidated the stream")
	}
	moved.Width += 2
	if matchesCaptureSource(moved, windowSource) {
		t.Fatal("accepted a changed window size")
	}
	displayCatalog := make(sourceCatalog)
	displayCatalog.refresh(displays, "epoch")
	displaySources, _ := displayCatalog.project(windowTestResource())
	client := &Client{epoch: "epoch"}
	resource := windowTestResource()
	response := Response{Sources: combinedSources(displaySources, []SourceDescriptor{windowSource})}
	if err := client.validateMediaResponse(Request{Operation: "sources", IncludeWindows: true, Resource: resource}, response); err != nil {
		t.Fatalf("valid mixed catalog rejected: %v", err)
	}
	if err := client.validateMediaResponse(Request{Operation: "sources", Resource: resource}, response); !errors.Is(err, ErrProtocol) {
		t.Fatalf("default catalog accepted a window: %v", err)
	}
	response.Sources[0], response.Sources[1] = response.Sources[1], response.Sources[0]
	if err := client.validateMediaResponse(Request{Operation: "sources", IncludeWindows: true, Resource: resource}, response); !errors.Is(err, ErrProtocol) {
		t.Fatalf("window-before-display catalog accepted: %v", err)
	}
}

func TestWindowCatalogFitsIPCWithEscapedTitles(t *testing.T) {
	displays := windowTestDisplays()
	displayCatalog := make(sourceCatalog)
	displayCatalog.refresh(displays, "epoch")
	displaySources, err := displayCatalog.project(windowTestResource())
	if err != nil {
		t.Fatal(err)
	}
	response := Response{Sources: displaySources}
	for len(response.Sources) < maxSourceCount {
		window := displaySources[0]
		window.Name = strings.Repeat("&", 256)
		window.Source = protocol.MirrorSource{Kind: protocol.MirrorSourceWindow, SourceID: windowIdentityPrefix + newEpoch()}
		window.Primary = false
		response.Sources = append(response.Sources, window)
	}
	limitWindowCatalog(&response)
	if len(response.Sources) <= 1 || response.Sources[0] != displaySources[0] {
		t.Fatal("the bounded catalog lost its display or all windows")
	}
	if err := WriteMessage(io.Discard, response); err != nil {
		t.Fatal(err)
	}
}
