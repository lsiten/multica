package protocol

const (
	WorkspaceLocalHandoffCopy                  = "workspace_local_handoff_copy"
	WorkspaceLocalHandoffRecoverMove           = "workspace_local_handoff_recover_move"
	DaemonCapabilityWorkspaceLocalHandoffV1    = "workspace-local-handoff-v1"
	DaemonCapabilityWorkspaceLocalAtomicMoveV1 = "workspace-local-atomic-move-v1"
	DaemonCapabilityWorkspaceLocalMoveProofV1  = "workspace-local-move-proof-v1"
	WorkspaceLocalHandoffDestinationConflict   = "local workspace copy destination already exists"
)

// WorkspaceLocalHandoffCommand carries a second independently authorized
// binding in the workspace of the source command. The trusted server resolves
// both bindings before enqueueing the command.
type WorkspaceLocalHandoffCommand struct {
	SourceDirectory   *bool                            `json:"source_directory,omitempty"`
	VerifyFolder      bool                             `json:"verify_folder,omitempty"`
	AttemptAtomicMove bool                             `json:"attempt_atomic_move,omitempty"`
	Destination       WorkspaceLocalHandoffDestination `json:"destination"`
}

type WorkspaceLocalHandoffDestination struct {
	RuntimeID         string `json:"runtime_id"`
	TaskID            string `json:"task_id,omitempty"`
	ProjectResourceID string `json:"project_resource_id,omitempty"`
	Path              string `json:"path"`
	DirectoryRoot     string `json:"directory_root,omitempty"`
	Scope             string `json:"scope,omitempty"`
	RelativePath      string `json:"relative_path"`
}

// WorkspaceLocalHandoffResult contains metadata of a confirmed copy or move.
type WorkspaceLocalHandoffResult struct {
	Directory bool   `json:"directory"`
	Bytes     int64  `json:"bytes"`
	SHA256    string `json:"sha256,omitempty"`
	Moved     bool   `json:"moved,omitempty"`
}
