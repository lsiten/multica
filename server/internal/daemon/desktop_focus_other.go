//go:build !darwin || !cgo

package daemon

func desktopTextTarget(_, _ int) bool { return false }
