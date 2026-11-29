package handler

import (
	"bytes"
	"encoding/hex"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/multica-ai/multica/server/internal/daemon/workspacefiles"
	"github.com/multica-ai/multica/server/internal/workspacetransfer"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/pion/webrtc/v4"
	"github.com/stretchr/testify/require"
)

func TestWorkspaceHandoffHTTPPublishesFolderThroughPeer(t *testing.T) {
	if !workspacefiles.SupportsHandoff() {
		t.Skip("platform does not support anchored workspace handoff")
	}
	f := newWorkspaceHandoffHTTPFixtureForEntry(t, true)
	payload := bytes.Repeat([]byte("folder-handoff-peer-only\x00\xff"), 4096)
	sourceFile := filepath.Join(f.source.path, "source-tree", "nested", "note.bin")
	require.NoError(t, os.MkdirAll(filepath.Dir(sourceFile), 0o700))
	require.NoError(t, os.WriteFile(sourceFile, payload, 0o600))
	sourceRoot := openWorkspaceHandoffTestRoot(t, f.source.path)
	privateRoot := openWorkspaceHandoffTestRoot(t, t.TempDir())
	archive, err := workspacefiles.ExportHandoffFolder(f.ctx, workspacefiles.HandoffPath{Root: sourceRoot, Path: "source-tree"}, privateRoot)
	require.NoError(t, err)
	defer archive.Close()
	folderManifest := archive.Manifest()
	manifest := workspacetransfer.Manifest{Size: folderManifest.Bytes, SHA256: folderManifest.SHA256}
	sender, offer, err := workspacetransfer.NewOffer(f.ctx, webrtc.Configuration{})
	require.NoError(t, err)
	defer sender.Close()

	started := f.async(http.MethodPost, "", f.input)
	source := f.claim(f.source, protocol.WorkspaceFolderHandoffOffer)
	require.Equal(t, f.input.Source.FileID, source.FileID)
	require.Equal(t, "source-tree", source.RelativePath)
	f.report(f.source, source, protocol.LocalReviewResult{WorkspaceTransfer: makeWorkspaceHandoffTestOffer(offer.SDP, manifest)})
	target := f.claim(f.destination, protocol.WorkspaceFolderHandoffReceiveOffer)
	require.Equal(t, f.input.Destination.RelativePath, target.RelativePath)
	require.Equal(t, manifest.Size, *target.WorkspaceTransferReceive.Size)
	require.Equal(t, hex.EncodeToString(manifest.SHA256[:]), target.WorkspaceTransferReceive.SHA256)
	receiver, answer, err := workspacetransfer.NewAnswer(f.ctx, webrtc.Configuration{}, offer)
	require.NoError(t, err)
	defer receiver.Close()
	f.report(f.destination, target, protocol.LocalReviewResult{WorkspaceTransferReceive: makeWorkspaceHandoffTestAnswer(answer.SDP)})
	apply := f.claim(f.source, protocol.WorkspaceFolderHandoffAnswer)
	require.Equal(t, answer.SDP, apply.WorkspaceTransfer.SDP.SDP)
	f.report(f.source, apply, protocol.LocalReviewResult{})
	controlBody := f.expect(<-started, http.StatusAccepted, workspaceHandoffReceiving)
	require.NotContains(t, controlBody, offer.SDP)

	var received bytes.Buffer
	done := make(chan error, 1)
	go func() {
		done <- receiver.Receive(f.ctx, workspacetransfer.Destination{Manifest: manifest, Writer: &received})
	}()
	require.NoError(t, sender.ApplyAnswer(f.ctx, answer))
	require.NoError(t, sender.Send(f.ctx, workspacetransfer.Source{Manifest: manifest, Reader: archive}))
	require.NoError(t, <-done)
	targetRoot := openWorkspaceHandoffTestRoot(t, f.destination.path)
	staged, err := workspacefiles.StageHandoffFolder(f.ctx, workspacefiles.HandoffPath{Root: targetRoot, Path: target.RelativePath},
		workspacefiles.HandoffFolderInput{Reader: &received, Manifest: folderManifest})
	require.NoError(t, err)
	defer staged.Close()
	targetFile := filepath.Join(f.destination.path, target.RelativePath, "nested", "note.bin")
	require.NoFileExists(t, targetFile)
	_, err = staged.Publish(f.ctx)
	require.NoError(t, err)

	status := f.async(http.MethodGet, f.idPath(), nil)
	poll := f.claim(f.destination, protocol.WorkspaceFolderHandoffReceiveStatus)
	confirmed := workspaceHandoffTestReceipt(protocol.WorkspaceTransferReceivePublished)
	confirmed.WorkspaceTransferReceive.SHA256 = hex.EncodeToString(manifest.SHA256[:])
	f.report(f.destination, poll, confirmed)
	receipt := f.expect(<-status, http.StatusOK, workspaceHandoffCopied)
	copied, err := os.ReadFile(targetFile)
	require.NoError(t, err)
	require.Equal(t, payload, copied)
	require.FileExists(t, sourceFile)
	f.expect(f.call(http.MethodPost, "", f.input), http.StatusOK, workspaceHandoffCopied)
	require.Equal(t, http.StatusConflict, f.call(http.MethodPost, f.idPath()+"/complete-move", nil).Code)
	t.Logf("HTTP setup=%d bytes receipt=%d bytes; Pion archive=%d bytes; published nested file=%d bytes", len(controlBody), len(receipt), manifest.Size, len(copied))
}

func TestWorkspaceHandoffHTTPRejectsFolderForLegacyRuntime(t *testing.T) {
	f := newWorkspaceHandoffHTTPFixtureForEntry(t, true)
	dbfx.Exec(t, `UPDATE agent_runtime SET metadata = jsonb_set(metadata, '{capabilities}', (metadata->'capabilities') - $1::text) WHERE id=$2`,
		protocol.DaemonCapabilityWorkspaceFolderHandoffV1, f.destination.runtime)
	response := f.call(http.MethodPost, "", f.input)
	require.Equal(t, http.StatusNotImplemented, response.Code, response.Body.String())
	require.Contains(t, response.Body.String(), "workspace_handoff_unsupported")
	require.Equal(t, http.StatusNotFound, f.call(http.MethodGet, f.idPath(), nil).Code)
}

func TestWorkspaceHandoffHTTPRequiresMatchingFolderPublicationDigest(t *testing.T) {
	f := newWorkspaceHandoffHTTPFixtureForEntry(t, true)
	start := f.async(http.MethodPost, "", f.input)
	source := f.claim(f.source, protocol.WorkspaceFolderHandoffOffer)
	offer := makeWorkspaceHandoffTestOffer("v=0\r\n", workspacetransfer.Manifest{Size: 1536})
	f.report(f.source, source, protocol.LocalReviewResult{WorkspaceTransfer: offer})
	target := f.claim(f.destination, protocol.WorkspaceFolderHandoffReceiveOffer)
	f.report(f.destination, target, protocol.LocalReviewResult{WorkspaceTransferReceive: makeWorkspaceHandoffTestAnswer("v=0\r\n")})
	answer := f.claim(f.source, protocol.WorkspaceFolderHandoffAnswer)
	f.report(f.source, answer, protocol.LocalReviewResult{})
	f.expect(<-start, http.StatusAccepted, workspaceHandoffReceiving)

	status := f.async(http.MethodGet, f.idPath(), nil)
	poll := f.claim(f.destination, protocol.WorkspaceFolderHandoffReceiveStatus)
	mismatch := workspaceHandoffTestReceipt(protocol.WorkspaceTransferReceivePublished)
	mismatch.WorkspaceTransferReceive.SHA256 = strings.Repeat("1", 64)
	f.report(f.destination, poll, mismatch)
	f.expect(<-status, http.StatusOK, workspaceHandoffUnknown)
}

func TestWorkspaceHandoffHTTPCompletesVerifiedFolderMove(t *testing.T) {
	if !workspacefiles.SupportsHandoff() {
		t.Skip("platform does not support anchored workspace handoff")
	}
	for _, name := range []string{"same_daemon", "different_daemons", "target_rewritten", "source_rewritten"} {
		t.Run(name, func(t *testing.T) {
			var f *workspaceHandoffHTTPFixture
			entry := "source-tree"
			if name == "same_daemon" {
				f = newWorkspaceHandoffLocalFixture(t, true)
				dbfx.Exec(t, "UPDATE workspace_file_resource SET directory=true WHERE id=$1", f.input.Source.FileID)
				entry = "source.bin"
			} else {
				f = newWorkspaceHandoffHTTPFixtureForEntry(t, true)
			}
			for _, side := range []workspaceHandoffTestSide{f.source, f.destination} {
				dbfx.Exec(t, `UPDATE agent_runtime SET metadata = jsonb_set(metadata, '{capabilities}', (metadata->'capabilities') || jsonb_build_array($1::text)) WHERE id=$2`,
					protocol.DaemonCapabilityWorkspaceVerifiedFolderMoveV1, side.runtime)
			}
			f.input.PrepareFolderMove = true
			dbfx.Cleanup(t, "DELETE FROM workspace_file_operation WHERE workspace_id=$1 AND command_id=$2", testWorkspaceID, "workspace-handoff-move:"+f.input.ID)
			payload := []byte("original nested data")
			sourceFile := filepath.Join(f.source.path, entry, "doc", "note")
			targetFile := filepath.Join(f.destination.path, f.input.Destination.RelativePath, "doc", "note")
			require.NoError(t, os.MkdirAll(filepath.Dir(sourceFile), 0o700))
			require.NoError(t, os.WriteFile(sourceFile, payload, 0o600))
			sourceRoot := openWorkspaceHandoffTestRoot(t, f.source.path)
			targetRoot := openWorkspaceHandoffTestRoot(t, f.destination.path)
			privateRoot := openWorkspaceHandoffTestRoot(t, t.TempDir())
			archive, err := workspacefiles.ExportHandoffFolder(f.ctx, workspacefiles.HandoffPath{Root: sourceRoot, Path: entry}, privateRoot)
			require.NoError(t, err)
			defer archive.Close()
			folderManifest := archive.Manifest()
			manifest := workspacetransfer.Manifest{Size: folderManifest.Bytes, SHA256: folderManifest.SHA256}
			digest := hex.EncodeToString(manifest.SHA256[:])
			verifyPath := workspacefiles.HandoffPath{Root: targetRoot, Path: f.input.Destination.RelativePath}
			start := f.async(http.MethodPost, "", f.input)
			if name == "same_daemon" {
				copy := f.claim(f.source, protocol.WorkspaceLocalHandoffCopy)
				require.True(t, copy.WorkspaceLocalHandoff.VerifyFolder)
				copied, err := copyFixtureWorkspaceHandoff(f, copy)
				require.NoError(t, err)
				require.True(t, copied.Directory)
				require.NoError(t, workspacefiles.VerifyHandoffFolder(f.ctx, verifyPath, digest))
				f.report(f.source, copy, protocol.LocalReviewResult{WorkspaceLocalHandoff: &protocol.WorkspaceLocalHandoffResult{
					Directory: true, Bytes: copied.Bytes, SHA256: digest,
				}})
				f.expect(<-start, http.StatusOK, workspaceHandoffCopied)
			} else {
				source := f.claim(f.source, protocol.WorkspaceFolderHandoffOffer)
				f.report(f.source, source, protocol.LocalReviewResult{WorkspaceTransfer: makeWorkspaceHandoffTestOffer("v=0\r\n", manifest)})
				target := f.claim(f.destination, protocol.WorkspaceFolderHandoffReceiveOffer)
				f.report(f.destination, target, protocol.LocalReviewResult{WorkspaceTransferReceive: makeWorkspaceHandoffTestAnswer("v=0\r\n")})
				answer := f.claim(f.source, protocol.WorkspaceFolderHandoffAnswer)
				f.report(f.source, answer, protocol.LocalReviewResult{})
				f.expect(<-start, http.StatusAccepted, workspaceHandoffReceiving)
				staged, err := workspacefiles.StageHandoffFolder(f.ctx, verifyPath,
					workspacefiles.HandoffFolderInput{Reader: archive, Manifest: folderManifest})
				require.NoError(t, err)
				defer staged.Close()
				_, err = staged.Publish(f.ctx)
				require.NoError(t, err)
				status := f.async(http.MethodGet, f.idPath(), nil)
				poll := f.claim(f.destination, protocol.WorkspaceFolderHandoffReceiveStatus)
				receipt := workspaceHandoffTestReceipt(protocol.WorkspaceTransferReceivePublished)
				receipt.WorkspaceTransferReceive.SHA256 = digest
				f.report(f.destination, poll, receipt)
				f.expect(<-status, http.StatusOK, workspaceHandoffCopied)
			}
			if name == "source_rewritten" {
				require.NoError(t, os.WriteFile(sourceFile, []byte("updated source"), 0o600))
			}
			if name == "target_rewritten" {
				require.NoError(t, os.WriteFile(targetFile, []byte("updated target"), 0o600))
			}
			movePath := f.idPath() + "/complete-move"
			move := f.async(http.MethodPost, movePath, nil)
			verify := f.claim(f.destination, protocol.WorkspaceFolderHandoffReceiveVerify)
			require.Equal(t, digest, verify.WorkspaceTransferReceive.SHA256)
			verifyErr := workspacefiles.VerifyHandoffFolder(f.ctx, verifyPath, digest)
			if name == "target_rewritten" {
				require.ErrorIs(t, verifyErr, workspacefiles.ErrHandoffIntegrity)
				f.report(f.destination, verify, protocol.LocalReviewResult{Error: "target changed"})
				f.expect(<-move, http.StatusConflict, workspaceHandoffCopied)
				require.FileExists(t, sourceFile)
				requireNoWorkspaceHandoffLocalCommands(f)
				return
			}
			require.NoError(t, verifyErr)
			f.report(f.destination, verify, protocol.LocalReviewResult{WorkspaceTransferReceive: &protocol.WorkspaceTransferReceiveResult{
				State: protocol.WorkspaceTransferReceivePublished, SHA256: digest,
			}})
			trash := f.claim(f.source, protocol.WorkspaceVerifiedFolderHandoffTrash)
			require.True(t, trash.FileOperation.ExpectedDirectory)
			require.Equal(t, digest, trash.FileOperation.ExpectedSHA256)
			f.report(f.source, trash, runWorkspaceHandoffTrashFixture(t, f, trash, name))
			if name == "source_rewritten" {
				f.expect(<-move, http.StatusConflict, workspaceHandoffCopied)
				require.FileExists(t, sourceFile)
			} else {
				f.expect(<-move, http.StatusOK, workspaceHandoffMoved)
				dbfx.Exec(t, "UPDATE workspace_handoff SET destination_binding=destination_binding-'move_state' WHERE workspace_id=$1 AND id=$2", testWorkspaceID, f.input.ID)
				f.expect(f.call(http.MethodGet, f.idPath(), nil), http.StatusOK, workspaceHandoffMoved)
				f.expect(f.call(http.MethodPost, movePath, nil), http.StatusOK, workspaceHandoffMoved)
				require.NoDirExists(t, filepath.Join(f.source.path, entry))
			}
			require.NoError(t, workspacefiles.VerifyHandoffFolder(f.ctx, verifyPath, digest))
			requireNoWorkspaceHandoffLocalCommands(f)
		})
	}
}

func openWorkspaceHandoffTestRoot(t *testing.T, path string) *os.Root {
	t.Helper()
	root, err := os.OpenRoot(path)
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, root.Close()) })
	return root
}
