//go:build unix

package daemon

import "syscall"

// A file replaced by a FIFO between Lstat and OpenFile must not block open.
const workspaceDownloadSourceOpenFlags = syscall.O_NONBLOCK | syscall.O_NOFOLLOW
