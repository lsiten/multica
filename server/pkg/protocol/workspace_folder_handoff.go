package protocol

const DaemonCapabilityWorkspaceFolderHandoffV1 = "workspace-folder-handoff-v1"
const DaemonCapabilityWorkspaceVerifiedFolderMoveV1 = "workspace-verified-folder-move-v1"

const MaxWorkspaceFolderHandoffArchiveBytes = 256 << 20

// ValidWorkspaceFolderHandoffArchiveSize bounds an uncompressed tar stream.
func ValidWorkspaceFolderHandoffArchiveSize(size int64) bool {
	const tarBlockBytes = 512
	const minimumSize = 3 * tarBlockBytes // One root header and two trailer blocks.
	return size >= minimumSize && size <= MaxWorkspaceFolderHandoffArchiveBytes && size%tarBlockBytes == 0
}

const (
	WorkspaceFolderHandoffOffer         = "workspace_folder_handoff_offer"
	WorkspaceFolderHandoffAnswer        = "workspace_folder_handoff_answer"
	WorkspaceFolderHandoffCancel        = "workspace_folder_handoff_cancel"
	WorkspaceFolderHandoffReceiveOffer  = "workspace_folder_handoff_receive_offer"
	WorkspaceFolderHandoffReceiveStatus = "workspace_folder_handoff_receive_status"
	WorkspaceFolderHandoffReceiveCancel = "workspace_folder_handoff_receive_cancel"
	WorkspaceFolderHandoffReceiveVerify = "workspace_folder_handoff_receive_verify"
	WorkspaceVerifiedFolderHandoffTrash = "workspace_verified_folder_handoff_trash"
)

func IsWorkspaceFolderHandoffSourceAction(action string) bool {
	switch action {
	case WorkspaceFolderHandoffOffer, WorkspaceFolderHandoffAnswer, WorkspaceFolderHandoffCancel:
		return true
	default:
		return false
	}
}

func IsWorkspaceFolderHandoffReceiveAction(action string) bool {
	switch action {
	case WorkspaceFolderHandoffReceiveOffer, WorkspaceFolderHandoffReceiveStatus, WorkspaceFolderHandoffReceiveCancel, WorkspaceFolderHandoffReceiveVerify:
		return true
	default:
		return false
	}
}
