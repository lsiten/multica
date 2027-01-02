//go:build !darwin || !cgo

package capture

func ShareableWindows() ([]ShareableWindow, error) { return nil, ErrUnsupported }
