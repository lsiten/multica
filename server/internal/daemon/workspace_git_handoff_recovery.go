package daemon

import (
	"context"
	"strings"
	"time"

	"github.com/multica-ai/multica/server/internal/daemon/localreview"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

type workspaceGitHandoffRecoveryDeadline struct {
	ExpiresAt time.Time `json:"expires_at"`
}

func gitHandoffReceivingName(receiptName string) string {
	return workspaceHandoffReceiptName("git-receiving", receiptName)
}

func (d *Daemon) recordWorkspaceGitHandoffReceiving(session *workspaceGitHandoffSession) error {
	if d.workspaceHandoffReceipts.root == "" {
		return nil
	}
	deadline, _ := session.life.Deadline()
	return d.workspaceHandoffReceipts.save(gitHandoffReceivingName(session.scope.receiptName(session.id)),
		workspaceGitHandoffRecoveryDeadline{ExpiresAt: deadline.Add(protocol.WorkspaceHandoffReceiptGrace).UTC()})
}

func gitHandoffPublicationName(receiptName string) string {
	return workspaceHandoffReceiptName("git-publication", receiptName)
}

func (d *Daemon) recoverWorkspaceGitHandoff(ctx context.Context, scope workspaceGitHandoffScope, id string, receiptOnly bool) *protocol.WorkspaceGitHandoffResult {
	name := scope.receiptName(id)
	var recovered protocol.WorkspaceGitHandoffResult
	if d.workspaceHandoffReceipts.read(name, &recovered) && recovered.SessionID == id && time.Now().Before(recovered.ExpiresAt) {
		if !receiptOnly || recovered.State == protocol.WorkspaceGitHandoffPublished || recovered.State == protocol.WorkspaceGitHandoffCanceled || recovered.State == protocol.WorkspaceGitHandoffFailed {
			return &recovered
		}
	}
	var publication workspaceGitHandoffRecoveryDeadline
	publicationName := gitHandoffPublicationName(name)
	if !d.workspaceHandoffReceipts.read(publicationName, &publication) {
		if receiptOnly {
			return nil
		}
		var receiving workspaceGitHandoffRecoveryDeadline
		if !d.workspaceHandoffReceipts.read(gitHandoffReceivingName(name), &receiving) ||
			!d.workspaceHandoffReceipts.absent(publicationName) || !time.Now().Before(receiving.ExpiresAt) {
			return nil
		}
		recovered = protocol.WorkspaceGitHandoffResult{SessionID: id, State: protocol.WorkspaceGitHandoffFailed,
			Error: "workspace Git handoff interrupted before publication", ExpiresAt: receiving.ExpiresAt}
		d.persistWorkspaceHandoffReceipt(name, recovered)
		return &recovered
	}
	if !time.Now().Before(publication.ExpiresAt) {
		return nil
	}
	target, err := d.resolveWorkspaceReviewPeerTarget(ctx, scope.binding)
	if err != nil {
		return nil
	}
	request := scope.repository(target.path)
	request.PublicationID = strings.TrimSuffix(name, ".json")
	ref, err := localreview.RecoverGitHandoffPublication(ctx, request)
	if err != nil || ref == "" || !target.unchanged() {
		return nil
	}
	recovered = protocol.WorkspaceGitHandoffResult{SessionID: id, State: protocol.WorkspaceGitHandoffPublished,
		IsolatedRef: ref, ExpiresAt: publication.ExpiresAt}
	if !receiptOnly {
		d.persistWorkspaceHandoffReceipt(name, recovered)
	}
	return &recovered
}
