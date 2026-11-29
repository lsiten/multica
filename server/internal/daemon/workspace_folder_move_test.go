//go:build linux || darwin

package daemon

import (
	"encoding/hex"
	"os"
	"path/filepath"
	"testing"

	"github.com/google/uuid"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/stretchr/testify/require"
)

func TestWorkspaceVerifiedFolderMoveUsesManagedChildAndRecoverableTrash(t *testing.T) {
	d, unexpected := workspaceLocalHandoffChild(t)
	source, destination := t.TempDir(), t.TempDir()
	nested := filepath.Join(source, "tree/nested")
	require.NoError(t, os.MkdirAll(nested, 0o700))
	require.NoError(t, os.WriteFile(filepath.Join(nested, "content"), []byte("before"), 0o600))
	require.NoError(t, os.Chmod(filepath.Join(nested, "content"), 0o662))
	require.NoError(t, os.Chmod(nested, 0o550))
	t.Cleanup(func() { os.Chmod(nested, 0o700) })
	directory := true
	copy := protocol.LocalReviewCommand{
		ID: "verified-folder-copy", Action: protocol.WorkspaceLocalHandoffCopy, ActorID: "actor", FileID: uuid.NewString(),
		WorkspaceID: "ws-leader", RuntimeID: "rt-leader", ProjectResourceID: "source-project", Path: source, DirectoryRoot: source,
		Scope: "directory", RelativePath: "tree",
		WorkspaceLocalHandoff: &protocol.WorkspaceLocalHandoffCommand{
			SourceDirectory: &directory, VerifyFolder: true,
			Destination: protocol.WorkspaceLocalHandoffDestination{
				RuntimeID: "rt-destination", ProjectResourceID: "destination-project", Path: destination, DirectoryRoot: destination,
				Scope: "directory", RelativePath: "copied",
			},
		},
	}
	expected := folderHandoffTestManifest(t, source)
	digest := hex.EncodeToString(expected.SHA256[:])
	copied := d.runRemoteReview(t.Context(), copy)
	require.Empty(t, copied.Error)
	require.NotNil(t, copied.WorkspaceLocalHandoff)
	require.True(t, copied.WorkspaceLocalHandoff.Directory)
	require.Equal(t, digest, copied.WorkspaceLocalHandoff.SHA256)
	destinationEntry := filepath.Join(destination, "copied/nested/content")
	require.FileExists(t, destinationEntry)
	verify := protocol.LocalReviewCommand{
		ID: "verified-folder-destination", Action: protocol.WorkspaceFolderHandoffReceiveVerify, ActorID: "actor",
		WorkspaceID: "ws-leader", RuntimeID: "rt-destination", ProjectResourceID: "destination-project",
		Path: destination, DirectoryRoot: destination, Scope: "directory", RelativePath: "copied",
		WorkspaceTransferReceive: &protocol.WorkspaceTransferReceiveCommand{SHA256: digest},
	}
	verification := d.runRemoteReview(t.Context(), verify)
	require.Empty(t, verification.Error)
	require.NotNil(t, verification.WorkspaceTransferReceive)
	require.Equal(t, protocol.WorkspaceTransferReceivePublished, verification.WorkspaceTransferReceive.State)
	require.Equal(t, digest, verification.WorkspaceTransferReceive.SHA256)
	require.Empty(t, verification.WorkspaceTransferReceive.SessionID)
	require.Nil(t, verification.WorkspaceTransferReceive.SDP)

	require.NoError(t, os.WriteFile(destinationEntry, []byte("edited"), 0o640))
	require.Nil(t, d.runRemoteReview(t.Context(), verify).WorkspaceTransferReceive)
	require.NoError(t, os.WriteFile(destinationEntry, []byte("before"), 0o640))

	trash := copy
	trash.Action, trash.WorkspaceLocalHandoff = protocol.WorkspaceVerifiedFolderHandoffTrash, nil
	trash.CommandID, trash.FileOperationID = "verified-folder-trash", uuid.NewString()
	trash.FileOperation = &protocol.WorkspaceFileOperation{
		Kind: protocol.WorkspaceTrash, Path: "tree", ExpectedDirectory: true, ExpectedFileID: copy.FileID, ExpectedSHA256: digest,
	}
	legacy := trash
	legacy.Action = "file_operation"
	require.True(t, d.runRemoteReview(t.Context(), legacy).FileOperationRejected)
	wrongFile := trash
	wrongFile.FileID = uuid.NewString()
	require.True(t, d.runRemoteReview(t.Context(), wrongFile).FileOperationRejected)

	require.NoError(t, os.WriteFile(filepath.Join(nested, "content"), []byte("edited"), 0o662))
	rejected := d.runRemoteReview(t.Context(), trash)
	require.True(t, rejected.FileOperationRejected, rejected.Error)
	require.False(t, rejected.EffectsUnknown)
	assertWorkspaceLocalHandoffBytes(t, source, "tree/nested/content", []byte("edited"))
	require.NoError(t, os.WriteFile(filepath.Join(nested, "content"), []byte("before"), 0o662))
	trash.CommandID, trash.FileOperationID = "verified-folder-trash-new-admission", uuid.NewString()
	trashed := d.runRemoteReview(t.Context(), trash)
	require.Empty(t, trashed.Error)
	receiptCommand := trash
	receiptCommand.Action = "file_operation"
	receipt, err := protocol.ParseWorkspaceFileReceipt(receiptCommand, trashed)
	require.NoError(t, err)
	require.True(t, receipt.Directory)
	require.Equal(t, digest, receipt.SHA256)
	require.Equal(t, trash.CommandID, receipt.RecoveryID)
	_, err = os.Lstat(filepath.Join(source, "tree"))
	require.ErrorIs(t, err, os.ErrNotExist)
	assertWorkspaceLocalHandoffBytes(t, destination, "copied/nested/content", []byte("before"))

	restore := receiptCommand
	restore.CommandID, restore.FileOperationID = "restore-verified-folder", uuid.NewString()
	restore.FileOperation = &protocol.WorkspaceFileOperation{Kind: protocol.WorkspaceRestore, Path: "tree", RecoveryID: receipt.RecoveryID}
	restored := d.runRemoteReview(t.Context(), restore)
	require.Empty(t, restored.Error)
	assertWorkspaceLocalHandoffBytes(t, source, "tree/nested/content", []byte("before"))
	replayed := d.runRemoteReview(t.Context(), trash)
	replayReceipt, err := protocol.ParseWorkspaceFileReceipt(receiptCommand, replayed)
	require.NoError(t, err, replayed.Error)
	require.Equal(t, receipt, replayReceipt)
	assertWorkspaceLocalHandoffBytes(t, source, "tree/nested/content", []byte("before"))
	require.Zero(t, unexpected.Load())
	t.Logf("verified folder sha256=%s, modified target and source rejected, recoverable directory receipt and replay confirmed", digest)
}
