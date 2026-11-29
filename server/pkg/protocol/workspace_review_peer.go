package protocol

import "time"

const (
	DaemonCapabilityWorkspaceReviewPeerV1          = "workspace-review-peer-v1"
	DaemonCapabilityWorkspaceReviewPeerAffinityV1  = "workspace-review-peer-affinity-v1"
	DaemonCapabilityWorkspaceReviewPreviewV1       = "workspace-review-preview-v1"
	DaemonCapabilityWorkspaceReviewPreviewRangesV1 = "workspace-review-preview-ranges-v1"
	DaemonCapabilityWorkspaceReviewSearchV1        = "workspace-review-search-v1"
)

const (
	WorkspaceReviewPeerOffer           = "workspace_review_peer_offer"
	WorkspaceReviewPeerRefresh         = "workspace_review_peer_refresh"
	WorkspaceReviewPeerClose           = "workspace_review_peer_close"
	WorkspaceReviewPeerCapacityReached = "workspace review peer capacity reached"
	MaxWorkspaceReviewSDPBytes         = 64 << 10
)

// WorkspaceReviewPeerCommand carries signaling only. The server relay sets
// workspace, runtime, actor, task or project resource, scope, and directory in
// LocalReviewCommand. Refresh and close must repeat the exact binding.
type WorkspaceReviewPeerCommand struct {
	ClaimantInstance        string                    `json:"claimant_instance,omitempty"`
	RequireClaimantInstance bool                      `json:"require_claimant_instance,omitempty"`
	SessionID               string                    `json:"session_id,omitempty"`
	SDP                     *MirrorSessionDescription `json:"sdp,omitempty"`
	ICE                     *MirrorICEConfig          `json:"ice,omitempty"`
	ParallelReads           bool                      `json:"parallel_reads,omitempty"`
}

// WorkspaceReviewPeerResult carries the inline answer and runtime lease. Only
// offer returns SDP. Close returns the time the grant ended.
type WorkspaceReviewPeerResult struct {
	RelayInstance      string                    `json:"relay_instance,omitempty"`
	SessionID          string                    `json:"session_id"`
	SDP                *MirrorSessionDescription `json:"sdp,omitempty"`
	ExpiresAt          time.Time                 `json:"expires_at"`
	CancelReads        bool                      `json:"cancel_reads,omitempty"`
	ParallelReads      bool                      `json:"parallel_reads,omitempty"`
	DirectoryPositions bool                      `json:"directory_positions,omitempty"`
	HistoryPositions   bool                      `json:"history_positions,omitempty"`
}

func IsWorkspaceReviewPeerAction(action string) bool {
	switch action {
	case WorkspaceReviewPeerOffer, WorkspaceReviewPeerRefresh, WorkspaceReviewPeerClose:
		return true
	default:
		return false
	}
}
