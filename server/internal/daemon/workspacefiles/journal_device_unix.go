//go:build linux || darwin

package workspacefiles

import (
	"os"
	"syscall"
)

// SameWorkspaceFileDevice checks whether an atomic move between the
// working directory and its private operation journal can be attempted.
func SameWorkspaceFileDevice(working, storage os.FileInfo) bool {
	source, ok := working.Sys().(*syscall.Stat_t)
	target, targetOK := storage.Sys().(*syscall.Stat_t)
	return ok && targetOK && source.Dev == target.Dev
}
