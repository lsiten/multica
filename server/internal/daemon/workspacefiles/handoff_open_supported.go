//go:build linux || darwin

package workspacefiles

import "syscall"

const handoffAnchoredPublication = true

// Nonblocking open prevents a source replaced by a FIFO from blocking the copy.
const handoffSourceOpenFlags = syscall.O_NONBLOCK | syscall.O_NOFOLLOW
