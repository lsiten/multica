package workspacefiles

import (
	"os"
	"syscall"
)

func handoffFileIdentity(_ *os.File, info os.FileInfo) handoffEntryIdentity {
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return handoffEntryIdentity{}
	}
	return handoffEntryIdentity{Device: uint64(stat.Dev), Inode: stat.Ino,
		BirthSec: stat.Birthtimespec.Sec, BirthNsec: stat.Birthtimespec.Nsec}
}
