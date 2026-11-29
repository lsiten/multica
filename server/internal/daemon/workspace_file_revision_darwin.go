package daemon

import (
	"os"
	"strconv"
	"syscall"
)

func workspaceFileChangeIdentity(_ *os.File, info os.FileInfo) (string, bool) {
	if stat, ok := info.Sys().(*syscall.Stat_t); ok {
		return strconv.FormatInt(stat.Ctimespec.Nano(), 10), true
	}
	return "", false
}
