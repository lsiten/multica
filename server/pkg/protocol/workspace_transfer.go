package protocol

import (
	"crypto/sha256"
	"encoding/hex"
	"time"
)

const DaemonCapabilityWorkspaceTransferDownloadV1 = "workspace-transfer-download-v1"
const DaemonCapabilityWorkspaceTransferDownloadLeaseV1 = "workspace-transfer-download-lease-v1"
const DaemonCapabilityWorkspaceTransferDownloadRevisionV1 = "workspace-transfer-download-revision-v1"
const DaemonCapabilityWorkspaceTransferDownloadResumeV1 = "workspace-transfer-download-resume-v1"
const DaemonCapabilityWorkspaceTransferDownloadAffinityV1 = "workspace-transfer-download-affinity-v1"

const (
	WorkspaceTransferOffer           = "workspace_transfer_offer"
	WorkspaceTransferAnswer          = "workspace_transfer_answer"
	WorkspaceTransferCancel          = "workspace_transfer_cancel"
	WorkspaceTransferRenew           = "workspace_transfer_renew"
	WorkspaceDownloadLeaseTTL        = 60 * time.Second
	WorkspaceDownloadWindowBytes     = 2 << 20
	MaxWorkspaceTransferSDPBytes     = 64 << 10
	WorkspaceDownloadRevisionChanged = "workspace transfer source revision changed"
)

// WorkspaceTransferCommand carries signaling only. The trusted relay resolves
// file identity, relative path, and directory through LocalReviewCommand.
type WorkspaceTransferCommand struct {
	SessionID               string                          `json:"session_id,omitempty"`
	SDP                     *MirrorSessionDescription       `json:"sdp,omitempty"`
	ICE                     *MirrorICEConfig                `json:"ice,omitempty"`
	LeaseExpiresAt          *time.Time                      `json:"lease_expires_at,omitempty"`
	Windowed                bool                            `json:"windowed,omitempty"`
	ClaimantInstance        string                          `json:"claimant_instance,omitempty"`
	RequireClaimantInstance bool                            `json:"require_claimant_instance,omitempty"`
	Resume                  *WorkspaceDownloadResumeRequest `json:"resume,omitempty"`
}

type WorkspaceDownloadResumeRequest struct {
	Offset int64  `json:"offset"`
	SHA256 string `json:"sha256"`
}

func (r WorkspaceDownloadResumeRequest) Valid() bool {
	if r.Offset <= 0 || r.Offset%WorkspaceDownloadWindowBytes != 0 || len(r.SHA256) != 2*sha256.Size {
		return false
	}
	_, err := hex.DecodeString(r.SHA256)
	return err == nil
}

type WorkspaceDownloadResumeResult struct {
	Offset       int64  `json:"offset"`
	SuffixSHA256 string `json:"suffix_sha256"`
}

type WorkspaceTransferResult struct {
	SessionID       string                         `json:"session_id"`
	SDP             MirrorSessionDescription       `json:"sdp"`
	Size            int64                          `json:"size"`
	SHA256          string                         `json:"sha256"`
	ContentRevision string                         `json:"content_revision,omitempty"`
	ExpiresAt       time.Time                      `json:"expires_at"`
	LeaseExpiresAt  *time.Time                     `json:"lease_expires_at,omitempty"`
	Windowed        bool                           `json:"windowed,omitempty"`
	Resumable       bool                           `json:"resumable,omitempty"`
	Resume          *WorkspaceDownloadResumeResult `json:"resume,omitempty"`
}

func IsWorkspaceTransferAction(action string) bool {
	switch action {
	case WorkspaceTransferOffer, WorkspaceTransferAnswer, WorkspaceTransferCancel, WorkspaceTransferRenew:
		return true
	default:
		return IsWorkspaceTransferReceiveAction(action) || IsWorkspaceFolderHandoffSourceAction(action)
	}
}
