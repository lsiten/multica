//go:build darwin && cgo

package capture

/*
#cgo CFLAGS: -x objective-c -fobjc-arc -fblocks
#cgo LDFLAGS: -framework AppKit -framework CoreGraphics -framework ScreenCaptureKit
#include "window.h"
*/
import "C"

// ShareableWindows returns visible ordinary application windows without prompting.
func ShareableWindows() ([]ShareableWindow, error) {
	var native [maxSourceWindowCount]C.VSShareableWindow
	var count C.uint32_t
	if status := C.vs_list_windows(&native[0], C.uint32_t(len(native)), &count); status != 0 {
		return nil, nativeError(status)
	}
	windows := make([]ShareableWindow, 0, int(count))
	for index := uint32(0); index < uint32(count); index++ {
		window := native[index]
		windows = append(windows, ShareableWindow{
			ID: uint32(window.id), ProcessID: uint32(window.process_id), DisplayID: uint32(window.display_id),
			X: int32(window.x), Y: int32(window.y), Layer: int32(window.layer),
			LogicalWidth: float64(window.logical_width), LogicalHeight: float64(window.logical_height), Scale: float64(window.scale),
			Title: C.GoString(&window.title[0]), ApplicationName: C.GoString(&window.application_name[0]), BundleIdentifier: C.GoString(&window.bundle_identifier[0]),
			OnScreen: window.on_screen != 0, RegularApplication: window.regular_application != 0,
			Hidden: window.hidden != 0, Shareable: window.shareable != 0,
		})
	}
	return windows, nil
}

const maxSourceWindowCount = 64
