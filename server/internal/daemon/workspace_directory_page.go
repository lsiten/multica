package daemon

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"time"

	"github.com/multica-ai/multica/server/internal/daemon/workspacefiles"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

type workspaceDirectoryEntry struct {
	Path         string `json:"path"`
	Size         int64  `json:"size"`
	Directory    bool   `json:"directory"`
	ModifiedAtMS int64  `json:"modified_at_ms"`
}

type workspaceDirectoryPage struct {
	FileOperationsSupported        bool                      `json:"file_operations_supported"`
	FileOperationIdentitySupported bool                      `json:"file_operation_identity_supported"`
	FileEditIdentitySupported      bool                      `json:"file_edit_identity_supported"`
	Path                           string                    `json:"path"`
	Entries                        []workspaceDirectoryEntry `json:"entries"`
	Recursive                      bool                      `json:"recursive"`
	ListingRevision                string                    `json:"listing_revision,omitempty"`
	NextOffset                     int                       `json:"next_offset"`
	HasMore                        bool                      `json:"has_more"`
	Truncated                      bool                      `json:"truncated"`
	entryNextOffsets               []int
}

type workspaceDirectoryCallerKey struct{}

// The authenticated relay, peer or owning desktop runtime supplies this
// context. Its task may differ from the resolved directory owner.
type workspaceDirectoryCaller struct {
	actorID   string
	runtimeID string
	taskID    string
}

type workspaceDirectoryLocation struct {
	caller    workspaceDirectoryCaller
	workspace string
	ownerRoot string
	resource  string
	root      string
	relative  string
}

type workspaceDirectoryBounds struct {
	offset        int
	limit         int
	revision      string
	peer          bool
	relayPosition bool
}

var (
	errInvalidWorkspaceDirectoryPage = errors.New("invalid directory page")
	errWorkspaceDirectoryListChanged = errors.New(protocol.WorkspaceDirectoryListingChanged)
	errWorkspaceDirectoryEntryPath   = errors.New("directory entry escapes root")
	errWorkspaceDirectoryPeerPath    = errors.New("directory page needs the relay path format")
	errWorkspaceHandoffStagingPath   = errors.New("workspace handoff staging is private")
)

// Only immediate children spend a page's budget. Keep offsets in the sorted
// name list, including names filtered from the response.
func (c *workspaceDirectoryCache) readPage(ctx context.Context, location workspaceDirectoryLocation, bounds workspaceDirectoryBounds) (workspaceDirectoryPage, error) {
	page, err := c.readPageOnce(ctx, location, bounds)
	if bounds.offset == 0 && bounds.revision == "" && errors.Is(err, errWorkspaceDirectoryListChanged) {
		return c.readPageOnce(ctx, location, bounds)
	}
	return page, err
}

func (c *workspaceDirectoryCache) readPageOnce(ctx context.Context, location workspaceDirectoryLocation, bounds workspaceDirectoryBounds) (workspaceDirectoryPage, error) {
	page := workspaceDirectoryPage{Entries: []workspaceDirectoryEntry{}, NextOffset: bounds.offset}
	if bounds.offset < 0 || bounds.limit < 0 || bounds.limit > 500 {
		return page, errInvalidWorkspaceDirectoryPage
	}
	if workspacefiles.IsHandoffStagingPath(location.relative) {
		return page, errWorkspaceHandoffStagingPath
	}
	limit := bounds.limit
	if limit == 0 {
		limit = 100
	}
	if err := ctx.Err(); err != nil {
		return page, err
	}
	root, err := os.OpenRoot(location.root)
	if err != nil {
		return page, err
	}
	defer root.Close()
	selected, err := root.OpenRoot(location.relative)
	if err != nil {
		return page, err
	}
	defer selected.Close()
	directory, err := selected.Open(".")
	if err != nil {
		return page, err
	}
	defer directory.Close()
	listing, err := c.readNames(ctx, location, directory, bounds.offset, time.Now())
	if err != nil {
		return page, err
	}
	if bounds.revision != "" && bounds.revision != listing.revision {
		return page, errWorkspaceDirectoryListChanged
	}
	page.ListingRevision = listing.revision
	names := listing.names
	for i := bounds.offset; i < len(names); i++ {
		if err := ctx.Err(); err != nil {
			return page, err
		}
		name := names[i]
		page.NextOffset = i + 1
		if name == ".git" || name == ".multica" {
			continue
		}
		relative := filepath.Join(location.relative, name)
		if !filepath.IsLocal(relative) {
			return page, errWorkspaceDirectoryEntryPath
		}
		if workspacefiles.IsHandoffStagingPath(relative) {
			continue
		}
		entryPath := filepath.ToSlash(relative)
		if bounds.peer && !bounds.relayPosition && !protocol.ValidWorkspaceOperationPath(entryPath) {
			continue
		}
		info, err := selected.Lstat(name)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				c.forgetListing(location, listing.revision)
				return workspaceDirectoryPage{}, errWorkspaceDirectoryListChanged
			}
			return page, err
		}
		if info.Mode()&os.ModeSymlink != 0 {
			continue
		}
		if bounds.relayPosition && !protocol.ValidWorkspaceOperationPath(entryPath) {
			return page, errWorkspaceDirectoryPeerPath
		}
		page.Entries = append(page.Entries, workspaceDirectoryEntry{
			Path: entryPath, Size: info.Size(), Directory: info.IsDir(), ModifiedAtMS: info.ModTime().UnixMilli(),
		})
		if bounds.peer {
			page.entryNextOffsets = append(page.entryNextOffsets, page.NextOffset)
		}
		if len(page.Entries) == limit {
			page.HasMore = i+1 < len(names)
			break
		}
	}
	return page, nil
}
