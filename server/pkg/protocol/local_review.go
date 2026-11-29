package protocol

import "encoding/json"

const WorkspaceDirectoryListingChanged = "directory changed; refresh to continue"

// IsBoundedWorkspaceFileRead identifies reads independent of Git review state.
func IsBoundedWorkspaceFileRead(action string, recursive *bool, revision string) bool {
	return (action == "workspace_files" && recursive != nil && !*recursive) ||
		(action == "file_content" && revision != "")
}

func (command LocalReviewCommand) IsWorkspaceFileRelayRead() bool {
	return command.Environment == nil && (command.Action == WorkspaceItemAction ||
		IsBoundedWorkspaceFileRead(command.Action, command.Recursive, command.SnapshotID))
}

type LocalReviewRuntimeBinding struct {
	WorkspaceID string `json:"workspace_id"`
	TaskID      string `json:"task_id"`
	RuntimeID   string `json:"runtime_id"`
	AgentID     string `json:"agent_id"`
}

type LocalReviewIndexSide string

func (side LocalReviewIndexSide) ValidFor(scope, action string) bool {
	return side == "" || (scope == "checkout" && action == "index" && (side == "overview" || side == "staged" || side == "unstaged"))
}

type LocalReviewCommand struct {
	WorkspaceGitHandoff      *WorkspaceGitHandoffCommand      `json:"workspace_git_handoff,omitempty"`
	WorkspaceLocalHandoff    *WorkspaceLocalHandoffCommand    `json:"workspace_local_handoff,omitempty"`
	WorkspaceReviewPeer      *WorkspaceReviewPeerCommand      `json:"workspace_review_peer,omitempty"`
	WorkspaceTransferReceive *WorkspaceTransferReceiveCommand `json:"workspace_transfer_receive,omitempty"`

	WorkspaceTransfer     *WorkspaceTransferCommand `json:"workspace_transfer,omitempty"`
	FileOperation         *WorkspaceFileOperation   `json:"file_operation,omitempty"`
	FileOperationID       string                    `json:"file_operation_id,omitempty"`
	FileID                string                    `json:"file_id,omitempty"`
	DirectoryRoot         string                    `json:"directory_root,omitempty"`
	ProjectResourceID     string                    `json:"project_resource_id,omitempty"`
	GitScope              string                    `json:"git_scope,omitempty"`
	CommitSHA             string                    `json:"commit_sha,omitempty"`
	GitMetadataOnly       bool                      `json:"git_metadata_only,omitempty"`
	Scope                 string                    `json:"scope,omitempty"`
	Environment           *EnvironmentCommand       `json:"environment,omitempty"`
	IndexID               string                    `json:"index_id,omitempty"`
	IndexSide             LocalReviewIndexSide      `json:"index_side,omitempty"`
	Branch                string                    `json:"branch,omitempty"`
	Head                  string                    `json:"head,omitempty"`
	Message               string                    `json:"message,omitempty"`
	Paths                 []string                  `json:"paths,omitempty"`
	CancellationSupported bool                      `json:"cancellation_supported,omitempty"`
	ID                    string                    `json:"id"`
	CommandID             string                    `json:"command_id,omitempty"`
	ClaimToken            string                    `json:"claim_token"`
	ReviewID              string                    `json:"review_id"`
	WorkspaceID           string                    `json:"workspace_id"`
	RuntimeID             string                    `json:"runtime_id"`
	TaskID                string                    `json:"task_id"`
	PreviewTaskID         string                    `json:"preview_task_id,omitempty"`
	Path                  string                    `json:"path"`
	Target                string                    `json:"target"`
	Action                string                    `json:"action"`
	SnapshotID            string                    `json:"snapshot_id"`
	VersionID             string                    `json:"version_id,omitempty"`
	FilePath              string                    `json:"file_path,omitempty"`
	RelativePath          string                    `json:"relative_path,omitempty"`
	Recursive             *bool                     `json:"recursive,omitempty"`
	Side                  string                    `json:"side,omitempty"`
	Offset                int                       `json:"offset,omitempty"`
	Limit                 int                       `json:"limit,omitempty"`
	ActorID               string                    `json:"actor_id,omitempty"`
	Comment               string                    `json:"comment,omitempty"`
	EditBase              string                    `json:"edit_base,omitempty"`
	EditNew               string                    `json:"edit_new,omitempty"`
	EditBaseSHA           string                    `json:"edit_base_sha,omitempty"`
}

type LocalReviewStatusRequest struct {
	ClaimToken string `json:"claim_token"`
}

type LocalReviewStatus struct {
	Active *bool `json:"active"`
}

type LocalReviewClaim struct {
	Command *LocalReviewCommand `json:"command"`
	HasMore bool                `json:"has_more,omitempty"`
}

type LocalReviewResult struct {
	WorkspaceItem            *WorkspaceItemMetadata          `json:"workspace_item,omitempty"`
	WorkspaceGitHandoff      *WorkspaceGitHandoffResult      `json:"workspace_git_handoff,omitempty"`
	WorkspaceLocalHandoff    *WorkspaceLocalHandoffResult    `json:"workspace_local_handoff,omitempty"`
	WorkspaceReviewPeer      *WorkspaceReviewPeerResult      `json:"workspace_review_peer,omitempty"`
	WorkspaceTransferReceive *WorkspaceTransferReceiveResult `json:"workspace_transfer_receive,omitempty"`

	WorkspaceTransfer              *WorkspaceTransferResult `json:"workspace_transfer,omitempty"`
	EffectsUnknown                 bool                     `json:"effects_unknown,omitempty"`
	FileOperationRejected          bool                     `json:"file_operation_rejected,omitempty"`
	FileOperationDestinationExists bool                     `json:"file_operation_destination_exists,omitempty"`
	Page                           json.RawMessage          `json:"page,omitempty"`
	Branches                       []string                 `json:"branches"`
	ClaimToken                     string                   `json:"claim_token"`
	Snapshot                       json.RawMessage          `json:"snapshot"`
	Review                         json.RawMessage          `json:"review,omitempty"`
	MergedCommit                   string                   `json:"merged_commit"`
	Error                          string                   `json:"error"`
	Edit                           json.RawMessage          `json:"edit,omitempty"`
}

func IsProjectDirectoryRead(action string) bool {
	switch action {
	case "git_history", "git_manifest", "branches", "repositories", "workspace_files", "file_content", "index", "lease", "versions", "manifest", "files", "file", "context", "content", "commits":
		return true
	default:
		return false
	}
}

func IsCheckoutRead(action string) bool {
	switch action {
	case "git_history", "git_manifest", "branches", "repositories", "index", "files", "file", "context", "content", "commits", "lease":
		return true
	default:
		return false
	}
}
