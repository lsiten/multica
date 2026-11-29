package workspacefiles

import (
	"os"

	"golang.org/x/sys/unix"
)

func handoffFileIdentity(file *os.File, _ os.FileInfo) handoffEntryIdentity {
	conn, err := file.SyscallConn()
	if err != nil {
		return handoffEntryIdentity{}
	}
	const fields = unix.STATX_INO | unix.STATX_BTIME
	var stat unix.Statx_t
	var statErr error
	if err := conn.Control(func(fd uintptr) {
		statErr = unix.Statx(int(fd), "", unix.AT_EMPTY_PATH|unix.AT_STATX_DONT_SYNC, fields, &stat)
	}); err != nil || statErr != nil || stat.Mask&fields != fields {
		return handoffEntryIdentity{}
	}
	return handoffEntryIdentity{Device: unix.Mkdev(stat.Dev_major, stat.Dev_minor), Inode: stat.Ino,
		BirthSec: stat.Btime.Sec, BirthNsec: int64(stat.Btime.Nsec)}
}
