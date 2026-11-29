package protocol

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"path"
	"strings"

	"github.com/google/uuid"
)

type WorkspaceFileOperationKind string

const DaemonCapabilityProjectWorkspaceFileOperationsV1 = "project-workspace-file-operations-v1"
const DaemonCapabilityProjectWorkspaceFileAdmittedWritesV1 = "project-workspace-file-admitted-writes-v1"
const WorkspaceVerifiedHandoffTrash = "workspace_verified_handoff_trash"

// IsProjectWorkspaceFileOperation reports the actions available to an owned project root.
func IsProjectWorkspaceFileOperation(action string) bool {
	return action == "file_operation" || action == "workspace_trash"
}

const (
	WorkspaceCreateFile      WorkspaceFileOperationKind = "create_file"
	WorkspaceCreateDirectory WorkspaceFileOperationKind = "create_directory"
	WorkspaceMove            WorkspaceFileOperationKind = "move"
	WorkspaceTrash           WorkspaceFileOperationKind = "trash"
	WorkspaceRestore         WorkspaceFileOperationKind = "restore"
)

var ErrInvalidWorkspaceFileOperation = errors.New("invalid workspace file operation")

type WorkspaceFileOperation struct {
	Kind              WorkspaceFileOperationKind `json:"kind"`
	Path              string                     `json:"path"`
	Destination       string                     `json:"destination,omitempty"`
	Content           string                     `json:"content,omitempty"`
	RecoveryID        string                     `json:"recovery_id,omitempty"`
	ExpectedFileID    string                     `json:"expected_file_id,omitempty"`
	ExpectedSHA256    string                     `json:"expected_sha256,omitempty"`
	ExpectedDirectory bool                       `json:"expected_directory,omitempty"`
}

type WorkspaceFileOperationResult struct {
	Kind        string                     `json:"kind"`
	CommandID   string                     `json:"command_id"`
	OperationID string                     `json:"operation_id,omitempty"`
	Operation   WorkspaceFileOperationKind `json:"operation"`
	Path        string                     `json:"path"`
	Destination string                     `json:"destination,omitempty"`
	RecoveryID  string                     `json:"recovery_id,omitempty"`
	Directory   bool                       `json:"directory"`
	SHA256      string                     `json:"sha256,omitempty"`
}

func ValidWorkspaceOperationPath(value string) bool {
	if value == "" || len(value) > 4096 || value == "." || strings.HasPrefix(value, "/") || path.Clean(value) != value || strings.ContainsAny(value, "\\\x00:") {
		return false
	}
	for _, part := range strings.Split(value, "/") {
		if part == ".." || strings.HasSuffix(part, ".") || strings.HasSuffix(part, " ") {
			return false
		}
		switch strings.ToLower(part) {
		case ".git", ".multica", ".task_owner", ".task_lock", ".review-runtime.json", ".local-review-cache":
			return false
		}
	}
	return true
}

func (operation WorkspaceFileOperation) Validate() error {
	if !ValidWorkspaceOperationPath(operation.Path) || len(operation.Content) > 256<<10 {
		return ErrInvalidWorkspaceFileOperation
	}
	if operation.ExpectedFileID != "" {
		if _, err := uuid.Parse(operation.ExpectedFileID); err != nil || len(operation.ExpectedFileID) != 36 || (operation.Kind != WorkspaceMove && operation.Kind != WorkspaceTrash) {
			return ErrInvalidWorkspaceFileOperation
		}
	}
	if operation.ExpectedSHA256 != "" {
		if operation.Kind != WorkspaceTrash || operation.ExpectedFileID == "" || !ValidWorkspaceFileSHA256(operation.ExpectedSHA256) {
			return ErrInvalidWorkspaceFileOperation
		}
	}
	if operation.ExpectedDirectory && operation.ExpectedSHA256 == "" {
		return ErrInvalidWorkspaceFileOperation
	}
	switch operation.Kind {
	case WorkspaceCreateFile:
		if operation.Destination != "" || operation.RecoveryID != "" {
			return ErrInvalidWorkspaceFileOperation
		}
	case WorkspaceCreateDirectory, WorkspaceTrash:
		if operation.Destination != "" || operation.RecoveryID != "" || operation.Content != "" {
			return ErrInvalidWorkspaceFileOperation
		}
	case WorkspaceMove:
		if !ValidWorkspaceOperationPath(operation.Destination) || operation.Path == operation.Destination || strings.HasPrefix(operation.Destination, operation.Path+"/") || operation.Content != "" || operation.RecoveryID != "" {
			return ErrInvalidWorkspaceFileOperation
		}
	case WorkspaceRestore:
		if operation.RecoveryID == "" || len(operation.RecoveryID) > 128 || operation.Destination != "" || operation.Content != "" {
			return ErrInvalidWorkspaceFileOperation
		}
	default:
		return ErrInvalidWorkspaceFileOperation
	}
	return nil
}

func ValidWorkspaceFileSHA256(value string) bool {
	if len(value) != 2*sha256.Size {
		return false
	}
	digest, err := hex.DecodeString(value)
	return err == nil && hex.EncodeToString(digest) == value
}
