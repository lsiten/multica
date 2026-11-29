//go:build !darwin || !cgo

package nativecapture

func listDisplays() ([]Display, error) { return nil, ErrUnsupported }
func supported() bool                  { return false }
func runLoop()                         {}
func stopLoop()                        {}
func startDisplayMonitor() error       { return ErrUnsupported }
func stopDisplayMonitor()              {}
func nativeDisplayState() uint64       { return 0 }
