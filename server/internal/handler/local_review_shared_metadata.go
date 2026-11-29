package handler

import (
	"encoding/json"
	"errors"

	"github.com/multica-ai/multica/server/pkg/protocol"
)

type sharedMetadataKind string

const (
	sharedDirectoryPage    sharedMetadataKind = "workspace_files"
	sharedGitHistory       sharedMetadataKind = "git_history"
	sharedRepositories     sharedMetadataKind = "repositories"
	sharedBranches         sharedMetadataKind = "branches"
	sharedFileOperation    sharedMetadataKind = "file_operation"
	sharedTrashPage        sharedMetadataKind = "workspace_trash"
	maxSharedMetadataBytes                    = 2 << 20
)

func sharedReviewMetadata(command protocol.LocalReviewCommand) sharedMetadataKind {
	switch command.Action {
	case string(sharedDirectoryPage):
		if command.Recursive != nil && !*command.Recursive {
			return sharedDirectoryPage
		}
	case string(sharedGitHistory):
		return sharedGitHistory
	case string(sharedRepositories):
		return sharedRepositories
	case string(sharedBranches):
		return sharedBranches
	case string(sharedFileOperation):
		if command.FileOperation != nil && command.FileOperation.Content == "" {
			return sharedFileOperation
		}
	case string(sharedTrashPage):
		return sharedTrashPage
	}
	return ""
}

func sharedWorkspaceFileCommand(command protocol.LocalReviewCommand) protocol.LocalReviewCommand {
	return protocol.LocalReviewCommand{
		Action: command.Action, Scope: command.Scope, TaskID: command.TaskID, Path: command.Path,
		DirectoryRoot: command.DirectoryRoot, ProjectResourceID: command.ProjectResourceID,
		WorkspaceID: command.WorkspaceID, RuntimeID: command.RuntimeID, ActorID: command.ActorID,
		CommandID: command.CommandID, FileOperationID: command.FileOperationID, FileOperation: command.FileOperation,
		Offset: command.Offset, Limit: command.Limit,
	}
}

type sharedDirectoryEntry struct {
	Path         *string `json:"path,omitempty"`
	Size         *int64  `json:"size,omitempty"`
	Directory    *bool   `json:"directory,omitempty"`
	ModifiedAtMS *int64  `json:"modified_at_ms,omitempty"`
}

type sharedDirectoryMetadata struct {
	Path                           *string                 `json:"path,omitempty"`
	Entries                        *[]sharedDirectoryEntry `json:"entries,omitempty"`
	Recursive                      *bool                   `json:"recursive,omitempty"`
	NextOffset                     *int                    `json:"next_offset,omitempty"`
	ListingRevision                string                  `json:"listing_revision,omitempty"`
	HasMore                        *bool                   `json:"has_more,omitempty"`
	Truncated                      *bool                   `json:"truncated,omitempty"`
	FileOperationsSupported        *bool                   `json:"file_operations_supported,omitempty"`
	FileOperationIdentitySupported *bool                   `json:"file_operation_identity_supported,omitempty"`
	FileEditIdentitySupported      *bool                   `json:"file_edit_identity_supported,omitempty"`
}

type sharedGitCommit struct {
	SHA     *string `json:"sha,omitempty"`
	Subject *string `json:"subject,omitempty"`
}

type sharedHistoryMetadata struct {
	Head       *string            `json:"head,omitempty"`
	Commits    *[]sharedGitCommit `json:"commits,omitempty"`
	NextOffset *int               `json:"next_offset,omitempty"`
	HasMore    *bool              `json:"has_more,omitempty"`
}

type sharedRepositoryMetadata struct {
	Repositories *[]string `json:"repositories,omitempty"`
}

func projectSharedMetadataPage[T any](raw json.RawMessage) (json.RawMessage, error) {
	var page *T
	if err := json.Unmarshal(raw, &page); err != nil {
		return nil, err
	}
	return json.Marshal(page)
}

func setSharedMetadata(kind sharedMetadataKind, receipt, result *protocol.LocalReviewResult) error {
	var err error
	switch kind {
	case sharedDirectoryPage:
		var page *sharedDirectoryMetadata
		if err := json.Unmarshal(result.Page, &page); err != nil {
			return err
		}
		if page != nil && page.ListingRevision != "" && !protocol.ValidWorkspaceContentRevision(page.ListingRevision) {
			return errors.New("invalid workspace directory listing revision")
		}
		receipt.Page, err = json.Marshal(page)
	case sharedGitHistory:
		receipt.Page, err = projectSharedMetadataPage[sharedHistoryMetadata](result.Page)
	case sharedRepositories:
		receipt.Page, err = projectSharedMetadataPage[sharedRepositoryMetadata](result.Page)
	case sharedBranches:
		receipt.Branches = result.Branches
	case sharedFileOperation:
		receipt.EffectsUnknown = result.EffectsUnknown
		receipt.FileOperationRejected = result.FileOperationRejected
		receipt.Page, err = projectSharedMetadataPage[struct {
			protocol.WorkspaceFileOperationResult
			Directory *bool `json:"directory,omitempty"`
		}](result.Page)
	case sharedTrashPage:
		receipt.Page, err = projectSharedMetadataPage[protocol.WorkspaceTrashPage](result.Page)
	default:
		return errors.New("unknown shared metadata kind")
	}
	return err
}
