//go:build !darwin && !linux && !windows

package daemon

import "os"

func workspaceFileChangeIdentity(_ *os.File, _ os.FileInfo) (string, bool) {
	return "", false
}
