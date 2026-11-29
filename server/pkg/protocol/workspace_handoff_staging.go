package protocol

import "strings"

const (
	WorkspaceHandoffMetadataDir      = ".multica"
	WorkspaceHandoffStagingDir       = "workspace-handoff"
	WorkspaceHandoffStagingNamespace = WorkspaceHandoffMetadataDir + "/" + WorkspaceHandoffStagingDir
)

// IsWorkspaceHandoffStagingPath matches the reserved namespace in any
// slash-separated workspace-relative path.
func IsWorkspaceHandoffStagingPath(relative string) bool {
	metadataParent := false
	for part := range strings.SplitSeq(relative, "/") {
		if metadataParent && strings.EqualFold(part, WorkspaceHandoffStagingDir) {
			return true
		}
		metadataParent = strings.EqualFold(part, WorkspaceHandoffMetadataDir)
	}
	return false
}
