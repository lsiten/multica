//go:build linux || darwin

package daemon

import (
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"testing"

	"github.com/google/uuid"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/stretchr/testify/require"
)

func TestWorkspaceHandoffMoveUsesManagedChildAndVerifiedTrash(t *testing.T) {
	d, unexpected := workspaceLocalHandoffChild(t)
	working := t.TempDir()
	name := filepath.Join(working, "source.bin")
	content := []byte("original bytes")
	require.NoError(t, os.WriteFile(name, content, 0o600))
	digestBytes := sha256.Sum256(content)
	digest := hex.EncodeToString(digestBytes[:])
	command := protocol.LocalReviewCommand{ID: "move-fixture", RuntimeID: "rt-leader", WorkspaceID: "ws-leader", ActorID: "actor",
		ProjectResourceID: "project-files", Path: working, DirectoryRoot: working, RelativePath: "source.bin",
		Action: protocol.WorkspaceTransferReceiveVerify, WorkspaceTransferReceive: &protocol.WorkspaceTransferReceiveCommand{SHA256: digest}}
	verified := d.runRemoteReview(t.Context(), command)
	require.Empty(t, verified.Error)
	require.NotNil(t, verified.WorkspaceTransferReceive)
	require.Equal(t, digest, verified.WorkspaceTransferReceive.SHA256)

	trash := command
	trash.Action, trash.CommandID, trash.FileOperationID, trash.WorkspaceTransferReceive = protocol.WorkspaceVerifiedHandoffTrash, "verified-move-fixture", uuid.NewString(), nil
	changedBytes := sha256.Sum256([]byte("changed bytes!"))
	trash.FileOperation = &protocol.WorkspaceFileOperation{Kind: protocol.WorkspaceTrash, Path: command.RelativePath,
		ExpectedFileID: uuid.NewString(), ExpectedSHA256: hex.EncodeToString(changedBytes[:])}
	rejected := d.runRemoteReview(t.Context(), trash)
	require.True(t, rejected.FileOperationRejected, rejected.Error)
	require.False(t, rejected.EffectsUnknown)
	unchanged, err := os.ReadFile(name)
	require.NoError(t, err)
	require.Equal(t, content, unchanged)

	trash.CommandID, trash.FileOperationID = "separately-authorized-move-fixture", uuid.NewString()
	trash.FileOperation.ExpectedSHA256 = digest
	first := d.runRemoteReview(t.Context(), trash)
	request := trash
	request.Action = "file_operation"
	receipt, err := protocol.ParseWorkspaceFileReceipt(request, first)
	require.NoError(t, err, first.Error)
	require.Equal(t, digest, receipt.SHA256)
	_, err = os.Lstat(name)
	require.ErrorIs(t, err, os.ErrNotExist)

	missing := d.runRemoteReview(t.Context(), command)
	require.NotEmpty(t, missing.Error)
	require.Nil(t, missing.WorkspaceTransferReceive)
	require.NoError(t, os.WriteFile(name, []byte("replacement"), 0o600))
	second := d.runRemoteReview(t.Context(), trash)
	replayed, err := protocol.ParseWorkspaceFileReceipt(request, second)
	require.NoError(t, err, second.Error)
	require.Equal(t, receipt, replayed)
	replacement, err := os.ReadFile(name)
	require.NoError(t, err)
	require.Equal(t, "replacement", string(replacement))
	require.Zero(t, unexpected.Load())
	t.Log("managed child verified the existing file, rejected the wrong digest, and replayed the original trash receipt while preserving a replacement")
}
