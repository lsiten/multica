//go:build !linux && !darwin

package workspacefiles

import "os"

func SameWorkspaceFileDevice(os.FileInfo, os.FileInfo) bool { return false }
