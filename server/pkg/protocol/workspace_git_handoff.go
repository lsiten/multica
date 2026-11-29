package protocol

import (
	"strings"
	"time"

	"github.com/google/uuid"
)

const DaemonCapabilityWorkspaceGitHandoffV1 = "workspace-git-handoff-v1"
const DaemonCapabilityWorkspaceGitHandoffAffinityV1 = "workspace-git-handoff-affinity-v1"

const workspaceGitHandoffInstancePrefix = "g1."

func WorkspaceGitHandoffSessionID(instance string, id uuid.UUID) string {
	if instance == "" {
		return id.String()
	}
	return workspaceGitHandoffInstancePrefix + instance + "." + id.String()
}

func ParseWorkspaceGitHandoffSession(session string) (instance string, valid bool) {
	id := session
	if value, bound := strings.CutPrefix(id, workspaceGitHandoffInstancePrefix); bound {
		var ok bool
		instance, id, ok = strings.Cut(value, ".")
		if !ok || !ValidLocalReviewRoutingKey(instance) {
			return "", false
		}
	}
	parsed, err := uuid.Parse(id)
	if err != nil || parsed == uuid.Nil || id != parsed.String() {
		return "", false
	}
	return instance, true
}

const (
	WorkspaceGitHandoffSourceOffer  = "workspace_git_handoff_source_offer"
	WorkspaceGitHandoffSourceAnswer = "workspace_git_handoff_source_answer"
	WorkspaceGitHandoffSourceStatus = "workspace_git_handoff_source_status"
	WorkspaceGitHandoffSourceCancel = "workspace_git_handoff_source_cancel"
	WorkspaceGitHandoffTargetOffer  = "workspace_git_handoff_target_offer"
	WorkspaceGitHandoffTargetStatus = "workspace_git_handoff_target_status"
	WorkspaceGitHandoffTargetCancel = "workspace_git_handoff_target_cancel"
)

type WorkspaceGitHandoffState string

const (
	WorkspaceGitHandoffOffered   WorkspaceGitHandoffState = "offered"
	WorkspaceGitHandoffSending   WorkspaceGitHandoffState = "sending"
	WorkspaceGitHandoffStaged    WorkspaceGitHandoffState = "staged"
	WorkspaceGitHandoffReceiving WorkspaceGitHandoffState = "receiving"
	WorkspaceGitHandoffPublished WorkspaceGitHandoffState = "published"
	WorkspaceGitHandoffCanceled  WorkspaceGitHandoffState = "canceled"
	WorkspaceGitHandoffFailed    WorkspaceGitHandoffState = "failed"
	WorkspaceGitHandoffUnknown   WorkspaceGitHandoffState = "unknown"
)

// WorkspaceGitHandoffSelection is compiled by the trusted relay, including the
// project repository's registered URL. Callers never supply a Git command.
type WorkspaceGitHandoffSelection struct {
	TransferID   string `json:"transfer_id"`
	ProjectID    string `json:"project_id"`
	RepositoryID string `json:"repository_id"`
	RepoURL      string `json:"repo_url"`
	BaseOID      string `json:"base_oid"`
	HeadOID      string `json:"head_oid"`
}

type WorkspaceGitHandoffCommand struct {
	WorkspaceGitHandoffSelection
	ClaimantInstance        string                    `json:"claimant_instance,omitempty"`
	RequireClaimantInstance bool                      `json:"require_claimant_instance,omitempty"`
	RecoverReceiptOnly      bool                      `json:"recover_receipt_only,omitempty"`
	SessionID               string                    `json:"session_id,omitempty"`
	SDP                     *MirrorSessionDescription `json:"sdp,omitempty"`
	ICE                     *MirrorICEConfig          `json:"ice,omitempty"`
	Size                    *int64                    `json:"size,omitempty"`
	SHA256                  string                    `json:"sha256,omitempty"`
	Windowed                bool                      `json:"windowed,omitempty"`
}

// A source's staged receipt confirms transport only. Only the target's
// published receipt confirms that the isolated ref was published. A missing
// receipt does not authorize another attempt.
type WorkspaceGitHandoffResult struct {
	SessionID   string                     `json:"session_id"`
	State       WorkspaceGitHandoffState   `json:"state"`
	SDP         *MirrorSessionDescription  `json:"sdp,omitempty"`
	Size        *int64                     `json:"size,omitempty"`
	SHA256      string                     `json:"sha256,omitempty"`
	Windowed    bool                       `json:"windowed,omitempty"`
	IsolatedRef string                     `json:"isolated_ref,omitempty"`
	Error       string                     `json:"error,omitempty"`
	Progress    *WorkspaceTransferProgress `json:"progress,omitempty"`
	ExpiresAt   time.Time                  `json:"expires_at"`
}

func IsWorkspaceGitHandoffAction(action string) bool {
	switch action {
	case WorkspaceGitHandoffSourceOffer, WorkspaceGitHandoffSourceAnswer, WorkspaceGitHandoffSourceStatus,
		WorkspaceGitHandoffSourceCancel, WorkspaceGitHandoffTargetOffer, WorkspaceGitHandoffTargetStatus, WorkspaceGitHandoffTargetCancel:
		return true
	default:
		return false
	}
}
