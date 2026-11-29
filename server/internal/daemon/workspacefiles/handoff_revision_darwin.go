package workspacefiles

import (
	"os"
	"syscall"
)

func handoffChangeTime(info os.FileInfo) int64 {
	return info.Sys().(*syscall.Stat_t).Ctimespec.Nano()
}
