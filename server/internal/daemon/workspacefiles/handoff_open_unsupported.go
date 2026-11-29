//go:build !linux && !darwin

package workspacefiles

import "os"

// The existing Windows no-replace helper resolves names from the original path
// rather than the held parent handles. Handoffs require both names anchored.
const handoffAnchoredPublication = false
const handoffSourceOpenFlags = 0

func handoffChangeTime(os.FileInfo) int64 { return 0 }
