package protocol

import (
	"crypto/sha256"
	"strings"
)

const (
	WorkspaceItemAction             = "workspace_item"
	DaemonCapabilityWorkspaceItemV1 = "workspace-item-v1"
)

// WorkspaceItemMetadata is the owning runtime's observation of one entry.
// Directory is required on the wire, including for a regular file.
type WorkspaceItemMetadata struct {
	Path            string `json:"path"`
	Directory       *bool  `json:"directory"`
	Size            *int64 `json:"size,omitempty"`
	ContentRevision string `json:"content_revision,omitempty"`
}

// WorkspaceItem is the server-authoritative identity of a selected entry.
type WorkspaceItem struct {
	Path              string `json:"path"`
	Directory         bool   `json:"directory"`
	Size              *int64 `json:"size,omitempty"`
	FileID            string `json:"file_id"`
	DirectoryID       string `json:"directory_id"`
	DirectoryRevision int64  `json:"directory_revision"`
	ContentRevision   string `json:"content_revision,omitempty"`
}

// ValidWorkspaceContentRevision checks the canonical digest used to pin a file view.
func ValidWorkspaceContentRevision(value string) bool {
	return len(value) == sha256.Size*2 && !strings.ContainsFunc(value, func(r rune) bool {
		return !(r >= '0' && r <= '9' || r >= 'a' && r <= 'f')
	})
}
