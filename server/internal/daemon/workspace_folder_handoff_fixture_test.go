package daemon

import "github.com/multica-ai/multica/server/pkg/protocol"

func folderHandoffReceiveOffer(root, relative string, sdp protocol.MirrorSessionDescription, size int64, digest string) protocol.LocalReviewCommand {
	return protocol.LocalReviewCommand{
		ID: "download", ClaimToken: "target-claim", Action: protocol.WorkspaceFolderHandoffReceiveOffer,
		WorkspaceID: "ws-leader", RuntimeID: "rt-target", ProjectResourceID: "target-project", ActorID: "actor",
		Path: root, DirectoryRoot: root, Scope: "directory", RelativePath: relative,
		WorkspaceTransferReceive: &protocol.WorkspaceTransferReceiveCommand{SDP: &sdp, Size: &size, SHA256: digest},
	}
}
