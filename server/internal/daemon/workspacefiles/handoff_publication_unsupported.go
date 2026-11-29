//go:build !linux && !darwin

package workspacefiles

import "os"

func handoffFileIdentity(*os.File, os.FileInfo) handoffEntryIdentity {
	return handoffEntryIdentity{}
}
