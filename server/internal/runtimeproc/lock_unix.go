//go:build !windows

package runtimeproc

import (
	"errors"
	"os"

	"golang.org/x/sys/unix"
)

func ownerLockContended(err error) bool { return errors.Is(err, unix.EWOULDBLOCK) }

func lockFile(path string) (*os.File, error) {
	fd, err := unix.Open(path, unix.O_CREAT|unix.O_RDWR|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0600)
	if err != nil {
		return nil, err
	}
	f := os.NewFile(uintptr(fd), path)
	if err = validatePrivateFile(f); err == nil {
		err = unix.Flock(fd, unix.LOCK_EX|unix.LOCK_NB)
	}
	if err != nil {
		f.Close()
		return nil, err
	}
	return f, nil
}
