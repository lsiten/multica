//go:build linux || darwin

package daemon

import (
	"archive/tar"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/multica-ai/multica/server/internal/daemon/workspacefiles"
	"github.com/multica-ai/multica/server/internal/workspacetransfer"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/pion/webrtc/v4"
	"github.com/stretchr/testify/require"
)

func TestWorkspaceFolderHandoffBetweenManagedRuntimeChildren(t *testing.T) {
	temporary := t.TempDir()
	t.Setenv("TMPDIR", temporary)
	sourceRelay := workspaceDownloadTestRelayForRuntime(t, "rt-source", "folder-source-daemon")
	targetRuntime, targetRelay := workspaceTransferTestRuntime(t, "rt-target", "folder-target-daemon")
	source, target := t.TempDir(), t.TempDir()
	content := bytes.Repeat([]byte("folder transfer fixture bytes only on Pion"), 60_000)
	require.NoError(t, os.MkdirAll(filepath.Join(source, "tree/nested/empty"), 0o700))
	require.NoError(t, os.WriteFile(filepath.Join(source, "tree/nested/file.txt"), content, 0o600))
	require.NoError(t, os.WriteFile(filepath.Join(source, "tree/first.txt"), []byte("first"), 0o600))
	manifest := folderHandoffTestManifest(t, source)
	sourceCommand := protocol.LocalReviewCommand{
		ID: "download", ClaimToken: "source-claim", Action: protocol.WorkspaceFolderHandoffOffer,
		WorkspaceID: "ws-leader", RuntimeID: "rt-source", ProjectResourceID: "source-project", ActorID: "actor",
		FileID: uuid.NewString(), Path: source, DirectoryRoot: source, Scope: "directory", RelativePath: "tree",
		WorkspaceTransfer: &protocol.WorkspaceTransferCommand{},
	}

	t.Run("source accepts only the authorized folder", func(t *testing.T) {
		require.NoError(t, os.Symlink("tree", filepath.Join(source, "tree-link")))
		for _, relative := range []string{"tree/nested/file.txt", "tree-link", "../tree", ".multica/workspace-handoff"} {
			rejected := sourceCommand
			rejected.RelativePath = relative
			result := sourceRelay(rejected)
			require.NotEmpty(t, result.Error, relative)
			require.Nil(t, result.WorkspaceTransfer, relative)
		}
		require.NoError(t, os.Symlink("../first.txt", filepath.Join(source, "tree/nested/link")))
		result := sourceRelay(sourceCommand)
		require.NotEmpty(t, result.Error)
		require.Nil(t, result.WorkspaceTransfer)
		require.NoError(t, os.Remove(filepath.Join(source, "tree/nested/link")))
		changed := sourceCommand
		changed.DirectoryRoot = target
		require.NotEmpty(t, sourceRelay(changed).Error)
		require.Empty(t, folderHandoffTemporaryEntries(t, temporary))
	})

	for _, test := range []struct {
		name  string
		state protocol.WorkspaceTransferReceiveState
	}{
		{"published", protocol.WorkspaceTransferReceivePublished},
		{"late_collision", protocol.WorkspaceTransferReceiveFailed},
		{"canceled", protocol.WorkspaceTransferReceiveCanceled},
		{"misrouted_to_legacy_file", protocol.WorkspaceTransferReceiveFailed},
	} {
		t.Run(test.name, func(t *testing.T) {
			windowed := test.state == protocol.WorkspaceTransferReceivePublished
			offerCommand := sourceCommand
			offerCommand.WorkspaceTransfer = &protocol.WorkspaceTransferCommand{Windowed: windowed}
			offerResult := sourceRelay(offerCommand)
			require.Empty(t, offerResult.Error)
			require.Equal(t, sourceCommand.ClaimToken, offerResult.ClaimToken)
			folderHandoffSignalOnly(t, offerResult, content)
			offer := offerResult.WorkspaceTransfer
			require.NotNil(t, offer)
			require.Equal(t, windowed, offer.Windowed)
			require.Equal(t, manifest.Bytes, offer.Size)
			digest := hex.EncodeToString(manifest.SHA256[:])
			require.Equal(t, digest, offer.SHA256)
			targetPath := filepath.Join(target, test.name)
			targetCommand := folderHandoffReceiveOffer(target, test.name, offer.SDP, offer.Size, offer.SHA256)
			targetCommand.WorkspaceTransferReceive.Windowed = offer.Windowed
			if test.name == "published" {
				invalidManifest := folderHandoffReceiveOffer(target, test.name, offer.SDP, offer.Size-1, offer.SHA256)
				result := targetRelay(invalidManifest)
				require.NotEmpty(t, result.Error)
				require.Nil(t, result.WorkspaceTransferReceive)
			}
			if test.name == "misrouted_to_legacy_file" {
				targetCommand.Action = protocol.WorkspaceTransferReceiveOffer
			}
			ordinary := targetCommand
			ordinary.Action = protocol.WorkspaceFolderHandoffReceiveStatus
			ordinary.RuntimeID = sourceCommand.RuntimeID
			require.NotEmpty(t, targetRelay(ordinary).Error)

			reply := targetRelay(targetCommand)
			require.Empty(t, reply.Error)
			folderHandoffSignalOnly(t, reply, content)
			answer := reply.WorkspaceTransferReceive
			require.NotNil(t, answer)
			require.NotNil(t, answer.SDP)
			require.Equal(t, windowed, answer.Windowed)
			require.Equal(t, protocol.WorkspaceTransferReceiving, answer.State)
			_, err := os.Lstat(targetPath)
			require.ErrorIs(t, err, os.ErrNotExist)
			status := targetCommand
			status.Action = protocol.WorkspaceFolderHandoffReceiveStatus
			if test.name == "misrouted_to_legacy_file" {
				status.Action = protocol.WorkspaceTransferReceiveStatus
			}
			status.WorkspaceTransferReceive = &protocol.WorkspaceTransferReceiveCommand{SessionID: answer.SessionID}
			send := sourceCommand
			send.Action = protocol.WorkspaceFolderHandoffAnswer
			send.WorkspaceTransfer = &protocol.WorkspaceTransferCommand{SessionID: offer.SessionID, SDP: answer.SDP}
			if test.name == "published" {
				fileAnswer := send
				fileAnswer.Action = protocol.WorkspaceTransferAnswer
				require.NotEmpty(t, sourceRelay(fileAnswer).Error)
				altered := send
				altered.ActorID = "different"
				require.NotEmpty(t, sourceRelay(altered).Error)
				assertFolderHandoffReceiptScope(t, targetRelay, status)
			}
			var existing os.FileInfo
			if test.name == "late_collision" {
				require.NoError(t, os.Mkdir(targetPath, 0o700))
				existing, err = os.Stat(targetPath)
				require.NoError(t, err)
			}
			if test.name == "canceled" {
				stop := status
				stop.Action = protocol.WorkspaceFolderHandoffReceiveCancel
				require.Equal(t, protocol.WorkspaceTransferReceiveCanceled, targetRelay(stop).WorkspaceTransferReceive.State)
				send.Action = protocol.WorkspaceFolderHandoffCancel
				send.WorkspaceTransfer.SDP = nil
				require.Empty(t, sourceRelay(send).Error)
			} else {
				require.Empty(t, sourceRelay(send).Error)
			}
			receipt := folderHandoffTerminal(t, targetRelay, status)
			require.Equal(t, test.state, receipt.State)
			require.False(t, receipt.ExpiresAt.Before(answer.ExpiresAt.Add(protocol.WorkspaceHandoffReceiptGrace)),
				"the target dropped its receipt before the API's recovery window closed")
			switch test.name {
			case "published":
				require.Equal(t, digest, receipt.SHA256)
				assertFolderHandoffReceiptScope(t, targetRelay, status)
				actual, err := os.ReadFile(filepath.Join(targetPath, "nested/file.txt"))
				require.NoError(t, err)
				require.Equal(t, content, actual)
				actual, err = os.ReadFile(filepath.Join(targetPath, "first.txt"))
				require.NoError(t, err)
				require.Equal(t, "first", string(actual))
				require.DirExists(t, filepath.Join(targetPath, "nested/empty"))
				restartWorkspaceTransferTestRuntime(t, targetRuntime)
				assertFolderHandoffReceiptScope(t, targetRelay, status)
				recovered := targetRelay(status)
				require.Empty(t, recovered.Error)
				require.Equal(t, receipt, recovered.WorkspaceTransferReceive)
				receiptPath := workspaceReceiveTestReceiptPath(targetRuntime, status)
				require.NoError(t, os.Remove(receiptPath))
				fromPublication := targetRelay(status)
				require.Empty(t, fromPublication.Error)
				require.Equal(t, receipt, fromPublication.WorkspaceTransferReceive)
				status.Action = protocol.WorkspaceFolderHandoffReceiveCancel
				require.Equal(t, protocol.WorkspaceTransferReceivePublished, targetRelay(status).WorkspaceTransferReceive.State)
				require.NoError(t, os.Remove(receiptPath))
				original := targetPath + ".original"
				require.NoError(t, os.Rename(targetPath, original))
				require.NoError(t, os.Mkdir(targetPath, 0o700))
				replaced := targetRelay(status)
				require.Equal(t, errWorkspaceReceiveSession.Error(), replaced.Error)
				require.Nil(t, replaced.WorkspaceTransferReceive)
				require.NoError(t, os.Remove(targetPath))
				require.NoError(t, os.Rename(original, targetPath))
			case "late_collision":
				require.Contains(t, receipt.Error, "already exists")
				after, err := os.Stat(targetPath)
				require.NoError(t, err)
				require.True(t, os.SameFile(existing, after))
				entries, err := os.ReadDir(targetPath)
				require.NoError(t, err)
				require.Empty(t, entries)
			case "canceled", "misrouted_to_legacy_file":
				_, err := os.Lstat(targetPath)
				require.ErrorIs(t, err, os.ErrNotExist)
			}
			require.Eventually(t, func() bool { return len(folderHandoffTemporaryEntries(t, temporary)) == 0 }, 5*time.Second, 25*time.Millisecond)
			entries, err := os.ReadDir(filepath.Join(target, ".multica", "workspace-handoff"))
			require.NoError(t, err)
			require.Empty(t, entries)
			actual, err := os.ReadFile(filepath.Join(source, "tree/nested/file.txt"))
			require.NoError(t, err)
			require.Equal(t, content, actual)
			t.Logf("folder outcome=%s archive_sha256=%s source_present=true target_stages=%d", receipt.State, digest, len(entries))
		})
	}

	t.Run("verify_then_recoverable_cross_daemon_trash", func(t *testing.T) {
		digest := hex.EncodeToString(manifest.SHA256[:])
		verify := folderHandoffReceiveOffer(target, "published", protocol.MirrorSessionDescription{}, manifest.Bytes, digest)
		verify.Action = protocol.WorkspaceFolderHandoffReceiveVerify
		verify.WorkspaceTransferReceive = &protocol.WorkspaceTransferReceiveCommand{SHA256: digest}
		verified := targetRelay(verify)
		require.Empty(t, verified.Error)
		require.NotNil(t, verified.WorkspaceTransferReceive)
		require.Equal(t, protocol.WorkspaceTransferReceivePublished, verified.WorkspaceTransferReceive.State)
		require.Equal(t, digest, verified.WorkspaceTransferReceive.SHA256)

		trash := sourceCommand
		trash.Action = protocol.WorkspaceVerifiedFolderHandoffTrash
		trash.WorkspaceTransfer = nil
		trash.CommandID, trash.FileOperationID = "cross-daemon-folder-trash", uuid.NewString()
		trash.FileOperation = &protocol.WorkspaceFileOperation{
			Kind: protocol.WorkspaceTrash, Path: trash.RelativePath, ExpectedDirectory: true,
			ExpectedFileID: trash.FileID, ExpectedSHA256: digest,
		}
		receiptResult := sourceRelay(trash)
		require.Empty(t, receiptResult.Error)
		trash.Action = "file_operation"
		receipt, err := protocol.ParseWorkspaceFileReceipt(trash, receiptResult)
		require.NoError(t, err)
		require.True(t, receipt.Directory)
		require.Equal(t, digest, receipt.SHA256)
		require.Equal(t, trash.CommandID, receipt.RecoveryID)
		_, err = os.Lstat(filepath.Join(source, "tree"))
		require.ErrorIs(t, err, os.ErrNotExist)
		assertWorkspaceLocalHandoffBytes(t, target, "published/nested/file.txt", content)
		t.Logf("cross-daemon target reverified SHA-256 %s and source returned a directory recovery receipt", digest)
	})
}

func TestWorkspaceFolderHandoffRejectsLinkedArchiveAfterTransportReceipt(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	relay := workspaceDownloadTestRelayForRuntime(t, "rt-target", "folder-target-daemon-link")
	root := t.TempDir()
	var archive bytes.Buffer
	tarWriter := tar.NewWriter(&archive)
	require.NoError(t, tarWriter.WriteHeader(&tar.Header{Name: ".", Mode: 0o700, Typeflag: tar.TypeDir}))
	require.NoError(t, tarWriter.WriteHeader(&tar.Header{Name: "escape", Typeflag: tar.TypeSymlink, Linkname: "../../outside"}))
	require.NoError(t, tarWriter.Close())
	sender, description, err := workspacetransfer.NewFolderOffer(ctx, webrtc.Configuration{})
	require.NoError(t, err)
	defer sender.Close()
	manifest := workspacetransfer.Manifest{Size: int64(archive.Len()), SHA256: sha256.Sum256(archive.Bytes())}
	digest := hex.EncodeToString(manifest.SHA256[:])
	command := folderHandoffReceiveOffer(root, "invalid", protocol.MirrorSessionDescription{Type: "offer", SDP: description.SDP}, manifest.Size, digest)
	result := relay(command)
	require.Empty(t, result.Error)
	answer := result.WorkspaceTransferReceive
	require.NotNil(t, answer)
	require.NoError(t, sender.ApplyAnswer(ctx, webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: answer.SDP.SDP}))
	require.NoError(t, sender.Send(ctx, workspacetransfer.Source{Manifest: manifest, Reader: &archive}))
	command.Action = protocol.WorkspaceFolderHandoffReceiveStatus
	command.WorkspaceTransferReceive = &protocol.WorkspaceTransferReceiveCommand{SessionID: answer.SessionID}
	receipt := folderHandoffTerminal(t, relay, command)
	require.Equal(t, protocol.WorkspaceTransferReceiveFailed, receipt.State)
	require.Empty(t, receipt.SHA256)
	_, err = os.Lstat(filepath.Join(root, "invalid"))
	require.ErrorIs(t, err, os.ErrNotExist)
	entries, err := os.ReadDir(filepath.Join(root, ".multica", "workspace-handoff"))
	require.NoError(t, err)
	require.Empty(t, entries)
	t.Log("Pion confirmed declared bytes, folder receipt failed, linked archive did not publish")
}

func folderHandoffTestManifest(t *testing.T, source string) workspacefiles.HandoffFileManifest {
	t.Helper()
	sourceRoot, err := os.OpenRoot(source)
	require.NoError(t, err)
	defer sourceRoot.Close()
	storage, err := os.OpenRoot(t.TempDir())
	require.NoError(t, err)
	defer storage.Close()
	archive, err := workspacefiles.ExportHandoffFolder(t.Context(), workspacefiles.HandoffPath{Root: sourceRoot, Path: "tree"}, storage)
	require.NoError(t, err)
	defer archive.Close()
	return archive.Manifest()
}

func folderHandoffReceiveOffer(root, relative string, sdp protocol.MirrorSessionDescription, size int64, digest string) protocol.LocalReviewCommand {
	return protocol.LocalReviewCommand{
		ID: "download", ClaimToken: "target-claim", Action: protocol.WorkspaceFolderHandoffReceiveOffer,
		WorkspaceID: "ws-leader", RuntimeID: "rt-target", ProjectResourceID: "target-project", ActorID: "actor",
		Path: root, DirectoryRoot: root, Scope: "directory", RelativePath: relative,
		WorkspaceTransferReceive: &protocol.WorkspaceTransferReceiveCommand{SDP: &sdp, Size: &size, SHA256: digest},
	}
}

func folderHandoffSignalOnly(t *testing.T, result protocol.LocalReviewResult, content []byte) {
	t.Helper()
	encoded, err := json.Marshal(result)
	require.NoError(t, err)
	require.NotContains(t, string(encoded), string(content))
	require.Empty(t, result.Page)
	require.Empty(t, result.Edit)
	require.Empty(t, result.Review)
	require.Contains(t, []string{"", "null"}, string(result.Snapshot))
}

func assertFolderHandoffReceiptScope(t *testing.T, relay func(protocol.LocalReviewCommand) protocol.LocalReviewResult, status protocol.LocalReviewCommand) {
	t.Helper()
	for _, alter := range []func(*protocol.LocalReviewCommand){
		func(c *protocol.LocalReviewCommand) { c.ActorID = "other" },
		func(c *protocol.LocalReviewCommand) { c.WorkspaceID = "other" },
		func(c *protocol.LocalReviewCommand) { c.RelativePath = "other" },
		func(c *protocol.LocalReviewCommand) { c.Action = protocol.WorkspaceTransferReceiveStatus },
	} {
		changed := status
		alter(&changed)
		result := relay(changed)
		require.NotEmpty(t, result.Error)
		require.Nil(t, result.WorkspaceTransferReceive)
	}
}

func folderHandoffTerminal(t *testing.T, relay func(protocol.LocalReviewCommand) protocol.LocalReviewResult, status protocol.LocalReviewCommand) *protocol.WorkspaceTransferReceiveResult {
	t.Helper()
	var receipt *protocol.WorkspaceTransferReceiveResult
	require.Eventually(t, func() bool {
		result := relay(status)
		receipt = result.WorkspaceTransferReceive
		return result.Error == "" && receipt != nil && receipt.State != protocol.WorkspaceTransferReceiving
	}, 5*time.Second, 25*time.Millisecond)
	require.Nil(t, receipt.SDP)
	return receipt
}

func folderHandoffTemporaryEntries(t *testing.T, root string) []string {
	t.Helper()
	entries, err := os.ReadDir(root)
	require.NoError(t, err)
	var names []string
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), "multica-workspace-folder-") {
			names = append(names, entry.Name())
		}
	}
	return names
}
