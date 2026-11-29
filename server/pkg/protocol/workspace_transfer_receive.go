package protocol

import "time"

const DaemonCapabilityWorkspaceTransferReceiveV1 = "workspace-transfer-receive-v1"
const DaemonCapabilityWorkspaceTransferHandoffAffinityV1 = "workspace-transfer-handoff-affinity-v1"
const DaemonCapabilityWorkspaceTransferRestartReclaimV1 = "workspace-transfer-restart-reclaim-v1"
const DaemonCapabilityWorkspaceHandoffWindowV1 = "workspace-handoff-window-v1"
const DaemonCapabilityWorkspaceVerifiedMoveV1 = "workspace-verified-move-v1"

const WorkspaceTransferDestinationExists = "workspace transfer destination already exists"

// WorkspaceHandoffReceiptGrace follows the admitted destination transfer deadline.
const WorkspaceHandoffReceiptGrace = 10 * time.Minute

const (
	WorkspaceTransferReceiveOffer  = "workspace_transfer_receive_offer"
	WorkspaceTransferReceiveStatus = "workspace_transfer_receive_status"
	WorkspaceTransferReceiveCancel = "workspace_transfer_receive_cancel"
	WorkspaceTransferReceiveVerify = "workspace_transfer_receive_verify"
)

type WorkspaceTransferReceiveState string

const (
	WorkspaceTransferReceiving        WorkspaceTransferReceiveState = "receiving"
	WorkspaceTransferReceivePublished WorkspaceTransferReceiveState = "published"
	WorkspaceTransferReceiveCanceled  WorkspaceTransferReceiveState = "canceled"
	WorkspaceTransferReceiveFailed    WorkspaceTransferReceiveState = "failed"
	WorkspaceTransferReceiveUnknown   WorkspaceTransferReceiveState = "unknown"
)

func (s WorkspaceTransferReceiveState) IsProvenTerminal() bool {
	return s == WorkspaceTransferReceivePublished || s == WorkspaceTransferReceiveCanceled || s == WorkspaceTransferReceiveFailed
}

// WorkspaceTransferReceiveCommand carries only signaling and the exact manifest.
// The trusted relay binds the receiving directory and file in LocalReviewCommand.
type WorkspaceTransferReceiveCommand struct {
	ClaimantInstance        string                    `json:"claimant_instance,omitempty"`
	RequireClaimantInstance bool                      `json:"require_claimant_instance,omitempty"`
	RecoverReceiptOnly      bool                      `json:"recover_receipt_only,omitempty"`
	ReclaimAfterRestart     bool                      `json:"reclaim_after_restart,omitempty"`
	SessionID               string                    `json:"session_id,omitempty"`
	SDP                     *MirrorSessionDescription `json:"sdp,omitempty"`
	ICE                     *MirrorICEConfig          `json:"ice,omitempty"`
	Size                    *int64                    `json:"size,omitempty"`
	SHA256                  string                    `json:"sha256,omitempty"`
	Windowed                bool                      `json:"windowed,omitempty"`
}

// WorkspaceTransferReceiveResult reports publication separately from the
// transport receipt, which acknowledges verified staging only.
type WorkspaceTransferReceiveResult struct {
	SessionID string                        `json:"session_id"`
	SDP       *MirrorSessionDescription     `json:"sdp,omitempty"`
	State     WorkspaceTransferReceiveState `json:"state"`
	Error     string                        `json:"error,omitempty"`
	SHA256    string                        `json:"sha256,omitempty"`
	Progress  *WorkspaceTransferProgress    `json:"progress,omitempty"`
	ExpiresAt time.Time                     `json:"expires_at"`
	Windowed  bool                          `json:"windowed,omitempty"`
}

type WorkspaceTransferProgress struct {
	ReceivedBytes int64 `json:"received_bytes"`
	TotalBytes    int64 `json:"total_bytes"`
}

func (p WorkspaceTransferProgress) Valid() bool {
	const maxSafeInteger = 1<<53 - 1
	return p.TotalBytes > 0 && p.TotalBytes <= maxSafeInteger &&
		p.ReceivedBytes >= 0 && p.ReceivedBytes <= p.TotalBytes
}

func IsWorkspaceTransferReceiveAction(action string) bool {
	switch action {
	case WorkspaceTransferReceiveOffer, WorkspaceTransferReceiveStatus, WorkspaceTransferReceiveCancel, WorkspaceTransferReceiveVerify:
		return true
	default:
		return IsWorkspaceFolderHandoffReceiveAction(action)
	}
}
