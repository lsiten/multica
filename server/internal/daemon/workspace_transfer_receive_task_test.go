package daemon

import (
	"bytes"
	"context"
	"crypto/sha256"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/daemon/workspacefiles"
	"github.com/multica-ai/multica/server/internal/workspacetransfer"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/pion/webrtc/v4"
	"github.com/stretchr/testify/require"
)

func TestWorkspaceReceivePublishesEmptyFileInOwnedTaskDirectory(t *testing.T) {
	if !workspacefiles.SupportsHandoff() {
		t.Skip("platform does not support anchored workspace handoff")
	}
	d := newGCTestDaemon(t, http.NotFoundHandler())
	d.rootCtx = t.Context()
	d.runtimeIndex = map[string]Runtime{"runtime": {ID: "runtime"}}
	d.workspaces = map[string]*workspaceState{"ws1": {runtimeIDs: []string{"runtime"}}}
	root := createTaskDir(t, d.cfg.WorkspacesRoot, "ws1", "task1", nil)
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	_, err := worktreeGit(ctx, root, "init")
	require.NoError(t, err)
	nested := filepath.Join(root, "nested")
	require.NoError(t, os.Mkdir(nested, 0o700))
	sender, offer, err := workspacetransfer.NewOffer(ctx, webrtc.Configuration{})
	require.NoError(t, err)
	defer sender.Close()
	manifest := workspacetransfer.Manifest{SHA256: sha256.Sum256(nil)}
	command := receiveTestOffer(nested, offer, manifest)
	command.WorkspaceID, command.RuntimeID, command.TaskID = "ws1", "runtime", "task1"
	command.ProjectResourceID, command.DirectoryRoot = "", ""
	unmanaged := d.runRemoteReview(ctx, command)
	require.NotEmpty(t, unmanaged.Error)
	require.Nil(t, unmanaged.WorkspaceTransferReceive)
	d.environmentServiceOwner = true
	accepted := d.runRemoteReview(ctx, command)
	require.Empty(t, accepted.Error)
	answer := accepted.WorkspaceTransferReceive
	require.NotNil(t, answer)
	require.NotNil(t, answer.SDP)
	require.NoError(t, sender.ApplyAnswer(ctx, webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: answer.SDP.SDP}))
	require.NoError(t, sender.Send(ctx, workspacetransfer.Source{Manifest: manifest, Reader: bytes.NewReader(nil)}))
	command.Action = protocol.WorkspaceTransferReceiveStatus
	command.WorkspaceTransferReceive = &protocol.WorkspaceTransferReceiveCommand{SessionID: answer.SessionID}
	require.Eventually(t, func() bool {
		result := d.runRemoteReview(ctx, command)
		return result.Error == "" && result.WorkspaceTransferReceive != nil && result.WorkspaceTransferReceive.State == protocol.WorkspaceTransferReceivePublished
	}, 5*time.Second, 25*time.Millisecond)
	stat, err := os.Stat(filepath.Join(nested, command.RelativePath))
	require.NoError(t, err)
	require.True(t, stat.Mode().IsRegular())
	require.Zero(t, stat.Size())
	_, err = os.Lstat(filepath.Join(root, command.RelativePath))
	require.ErrorIs(t, err, os.ErrNotExist)
	t.Log("unmanaged offer refused; managed task receipt placed a zero-byte regular file only in the authorized Git subdirectory")
}
