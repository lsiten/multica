package nativecapture

import (
	"encoding/hex"
	"encoding/json"
	"math"
	"os"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/multica-ai/multica/server/internal/mirror/nativecapture/capture"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

const (
	maxSourceCount          = 64
	minimumWindowDimension  = 64
	windowIdentityPrefix    = "window:"
	windowIdentityHexLength = 64
)

// Window contains sensitive native identifiers only inside the helper boundary.
type Window = capture.ShareableWindow

type windowRecord struct {
	window           Window
	sourceID         string
	generation       string
	geometryRevision uint64
}

type windowCatalog map[uint32]windowRecord

func validWindowSource(source protocol.MirrorSource) bool {
	if source.Kind != protocol.MirrorSourceWindow || !strings.HasPrefix(source.SourceID, windowIdentityPrefix) ||
		len(source.SourceID) != len(windowIdentityPrefix)+windowIdentityHexLength {
		return false
	}
	_, err := hex.DecodeString(source.SourceID[len(windowIdentityPrefix):])
	return err == nil
}

func normalizeWindow(window Window, displays []Display) (Window, bool) {
	if window.ID == 0 || window.ProcessID == 0 || window.ProcessID == uint32(os.Getpid()) ||
		!window.Shareable || !window.OnScreen || !window.RegularApplication || window.Hidden ||
		window.X < -32768 || window.X > 32768 || window.Y < -32768 || window.Y > 32768 ||
		window.Layer != 0 || window.LogicalWidth < minimumWindowDimension || window.LogicalHeight < minimumWindowDimension ||
		window.LogicalWidth > 32768 || window.LogicalHeight > 32768 ||
		math.IsNaN(window.LogicalWidth) || math.IsInf(window.LogicalWidth, 0) ||
		math.IsNaN(window.LogicalHeight) || math.IsInf(window.LogicalHeight, 0) {
		return Window{}, false
	}
	// Desktop and system panels are not ordinary application capture sources.
	switch window.BundleIdentifier {
	case "com.apple.dock", "com.apple.WindowServer", "com.apple.controlcenter", "com.apple.systemuiserver":
		return Window{}, false
	}
	for _, display := range displays {
		if display.ID != window.DisplayID || display.ID == 0 || display.Scale <= 0 || display.Scale > 16 ||
			math.IsNaN(display.Scale) || math.IsInf(display.Scale, 0) {
			continue
		}
		if window.Scale != display.Scale {
			return Window{}, false
		}
		width, height := math.Round(window.LogicalWidth*display.Scale), math.Round(window.LogicalHeight*display.Scale)
		if width <= 0 || height <= 0 || width > 32768 || height > 32768 {
			return Window{}, false
		}
		window.Scale = display.Scale
		return window, true
	}
	return Window{}, false
}

func windowPixelSize(window Window) (uint32, uint32) {
	return uint32(math.Round(window.LogicalWidth * window.Scale)), uint32(math.Round(window.LogicalHeight * window.Scale))
}

func windowName(window Window) string {
	application := strings.TrimSpace(strings.ToValidUTF8(window.ApplicationName, ""))
	title := strings.TrimSpace(strings.ToValidUTF8(window.Title, ""))
	name := application
	if title != "" {
		if name != "" {
			name += " — "
		}
		name += title
	}
	if name == "" {
		name = "Window"
	}
	for len(name) > 256 {
		_, size := utf8.DecodeLastRuneInString(name)
		name = name[:len(name)-size]
	}
	return name
}

func windowGeometryChanged(previous, current Window) bool {
	return previous.DisplayID != current.DisplayID ||
		previous.LogicalWidth != current.LogicalWidth || previous.LogicalHeight != current.LogicalHeight ||
		previous.Scale != current.Scale
}

func (c windowCatalog) refresh(windows []Window, displays []Display) {
	next := make(windowCatalog, len(windows))
	for _, candidate := range windows {
		window, ok := normalizeWindow(candidate, displays)
		if !ok {
			continue
		}
		if _, duplicate := next[window.ID]; duplicate {
			continue
		}
		record, exists := c[window.ID]
		if !exists || record.window.ProcessID != window.ProcessID {
			record = windowRecord{
				sourceID: windowIdentityPrefix + newEpoch(), generation: newEpoch(), geometryRevision: 1,
			}
		} else if windowGeometryChanged(record.window, window) {
			record.geometryRevision++
		}
		record.window = window
		next[window.ID] = record
	}
	clear(c)
	for id, record := range next {
		c[id] = record
	}
}

func (c windowCatalog) project(key protocol.ResourceKey, nativeEpoch string) ([]SourceDescriptor, error) {
	if err := key.Validate(); err != nil {
		return nil, err
	}
	if key.UID != uint32(os.Getuid()) {
		return nil, ErrProtocol
	}
	sources := make([]SourceDescriptor, 0, len(c))
	for _, record := range c {
		window := record.window
		width, height := windowPixelSize(window)
		resource := key
		resource.DisplayID = window.DisplayID
		sources = append(sources, SourceDescriptor{
			MirrorSourceBinding: protocol.MirrorSourceBinding{
				Resource:    resource,
				Source:      protocol.MirrorSource{Kind: protocol.MirrorSourceWindow, SourceID: record.sourceID},
				NativeEpoch: nativeEpoch, Generation: record.generation, Primary: false,
			},
			DisplayID: window.DisplayID, Name: windowName(window), Width: width, Height: height,
			LogicalWidth: window.LogicalWidth, LogicalHeight: window.LogicalHeight, Scale: window.Scale,
			X: window.X, Y: window.Y, GeometryRevision: record.geometryRevision,
		})
	}
	sort.Slice(sources, func(i, j int) bool {
		if sources[i].Name == sources[j].Name {
			return sources[i].Source.SourceID < sources[j].Source.SourceID
		}
		return sources[i].Name < sources[j].Name
	})
	return sources, nil
}

func windowDescriptorGeometryMatches(window Window, source SourceDescriptor) bool {
	width, height := windowPixelSize(window)
	return source.DisplayID == window.DisplayID && source.Width == width && source.Height == height &&
		source.LogicalWidth == window.LogicalWidth && source.LogicalHeight == window.LogicalHeight && source.Scale == window.Scale
}

func (c windowCatalog) authorizedWindow(source SourceDescriptor) (Window, bool) {
	if !validWindowSource(source.Source) || source.Primary || source.X < -32768 || source.X > 32768 || source.Y < -32768 || source.Y > 32768 {
		return Window{}, false
	}
	for _, record := range c {
		if record.sourceID == source.Source.SourceID && record.generation == source.Generation &&
			record.geometryRevision == source.GeometryRevision && record.window.X == source.X && record.window.Y == source.Y &&
			windowDescriptorGeometryMatches(record.window, source) {
			return record.window, true
		}
	}
	return Window{}, false
}

func windowSourcePresent(windows []Window, displays []Display, source SourceDescriptor, authorized Window) bool {
	for _, candidate := range windows {
		window, ok := normalizeWindow(candidate, displays)
		if ok && window.ID == authorized.ID && window.ProcessID == authorized.ProcessID &&
			windowDescriptorGeometryMatches(window, source) {
			return true
		}
	}
	return false
}

func combinedSources(displays, windows []SourceDescriptor) []SourceDescriptor {
	sources := make([]SourceDescriptor, 0, min(maxSourceCount, len(displays)+len(windows)))
	sources = append(sources, displays...)
	if len(sources) > maxSourceCount {
		sources = sources[:maxSourceCount]
	}
	if len(sources) < maxSourceCount {
		remaining := maxSourceCount - len(sources)
		sources = append(sources, windows[:min(remaining, len(windows))]...)
	}
	return sources
}

// Escaped window titles can exhaust the IPC byte limit before the item limit.
// Drop only trailing window entries so a long title never tears down the host.
func limitWindowCatalog(response *Response) {
	body, err := json.Marshal(response)
	if err != nil || len(body) <= MaxMessageBytes {
		return
	}
	size := len(body)
	for size > MaxMessageBytes && len(response.Sources) > 0 {
		last := len(response.Sources) - 1
		entry := response.Sources[last]
		if entry.Source.Kind != protocol.MirrorSourceWindow {
			break
		}
		encoded, err := json.Marshal(entry)
		if err != nil {
			break
		}
		size -= len(encoded) + 1
		response.Sources = response.Sources[:last]
	}
}

type windowInventory struct {
	enumerate func() ([]Window, error)
	now       func() time.Time
	maxAge    time.Duration

	mu      sync.Mutex
	loaded  bool
	last    time.Time
	windows []Window
}

func (i *windowInventory) current(force bool) ([]Window, error) {
	i.mu.Lock()
	defer i.mu.Unlock()
	now := i.now()
	if !force && i.loaded && now.Sub(i.last) < i.maxAge {
		return i.windows, nil
	}
	windows, err := i.enumerate()
	if err != nil {
		return nil, err
	}
	i.windows, i.last, i.loaded = windows, now, true
	return windows, nil
}
