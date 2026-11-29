package daemon

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/daemon/workspacefiles"
	"github.com/multica-ai/multica/server/internal/runtimeproc"
	"github.com/multica-ai/multica/server/internal/workspacetransfer"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/pion/webrtc/v4"
	"github.com/stretchr/testify/require"
)

func TestWorkspaceReceivePublishesThroughEnvironmentChild(t *testing.T) {
	if !workspacefiles.SupportsHandoff() {
		t.Skip("platform does not support anchored workspace handoff")
	}
	runtime, relay := workspaceTransferTestRuntime(t, "rt-leader", "owned-transfer-daemon")
	content := bytes.Repeat([]byte{0x00, 0xff, 0x93, 0xca, 0x11}, 50_000)
	for _, tc := range []struct {
		name  string
		state protocol.WorkspaceTransferReceiveState
	}{
		{"published", protocol.WorkspaceTransferReceivePublished},
		{"late_collision", protocol.WorkspaceTransferReceiveFailed},
		{"destination_rebound", protocol.WorkspaceTransferReceiveFailed},
		{"integrity", protocol.WorkspaceTransferReceiveFailed},
		{"canceled", protocol.WorkspaceTransferReceiveCanceled},
		{"canceled_in_flight", protocol.WorkspaceTransferReceiveCanceled},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
			defer cancel()
			root := t.TempDir()
			destination := root
			var selected, replacement string
			if tc.name == "destination_rebound" {
				destination = filepath.Join(root, "first")
				replacement = filepath.Join(root, "second")
				selected = filepath.Join(root, "selected")
				require.NoError(t, os.Mkdir(destination, 0o700))
				require.NoError(t, os.Mkdir(replacement, 0o700))
				require.NoError(t, os.Symlink(destination, selected))
			}
			path := filepath.Join(destination, "destination.bin")
			sourcePath := filepath.Join(t.TempDir(), "source.bin")
			require.NoError(t, os.WriteFile(sourcePath, content, 0o600))
			source, err := os.Open(sourcePath)
			require.NoError(t, err)
			defer source.Close()

			sender, offer, err := workspacetransfer.NewOffer(ctx, webrtc.Configuration{})
			require.NoError(t, err)
			defer sender.Close()
			manifest := workspacetransfer.Manifest{Size: int64(len(content)), SHA256: sha256.Sum256(content)}
			command := receiveTestOffer(root, offer, manifest)
			if selected != "" {
				command.Path = selected
			}
			if tc.name == "integrity" {
				wrong := manifest.SHA256
				wrong[0] ^= 1
				command.WorkspaceTransferReceive.SHA256 = hex.EncodeToString(wrong[:])
			}
			if tc.name == "published" {
				testWorkspaceReceiveOfferBinding(t, relay, command)
				command.WorkspaceTransferReceive.ClaimantInstance = protocol.LocalReviewInstance(strings.Repeat("A", 26))
				command.WorkspaceTransferReceive.RequireClaimantInstance = true
			}
			result := relay(command)
			require.Empty(t, result.Error)
			require.Equal(t, command.ClaimToken, result.ClaimToken)
			require.Empty(t, result.Page)
			require.Empty(t, result.Edit)
			require.Empty(t, result.Review)
			answer := result.WorkspaceTransferReceive
			require.NotNil(t, answer)
			require.NotEmpty(t, answer.SessionID)
			require.Equal(t, protocol.WorkspaceTransferReceiving, answer.State)
			require.NotNil(t, answer.SDP)
			require.Equal(t, "answer", answer.SDP.Type)
			require.NoFileExists(t, path)

			command.Action = protocol.WorkspaceTransferReceiveStatus
			command.WorkspaceTransferReceive = &protocol.WorkspaceTransferReceiveCommand{SessionID: answer.SessionID}
			var publishedStageRecord []byte
			if tc.name == "published" {
				publishedStageRecord, err = os.ReadFile(workspaceReceiveTestStagePath(runtime, command))
				require.NoError(t, err)
				testWorkspaceReceiveReceiptBinding(t, relay, command)
			}
			if tc.name == "late_collision" {
				require.NoError(t, os.WriteFile(path, []byte("existing destination"), 0o600))
			}
			if tc.name == "destination_rebound" {
				require.NoError(t, os.Remove(selected))
				require.NoError(t, os.Symlink(replacement, selected))
			}
			if tc.name == "canceled_in_flight" {
				cancelAfterPartialReceive(t, ctx, relay, command, sender, answer.SDP.SDP, manifest, source, destination)
			} else if tc.name == "canceled" {
				stop := command
				stop.Action = protocol.WorkspaceTransferReceiveCancel
				canceled := relay(stop)
				require.Empty(t, canceled.Error)
				require.NotNil(t, canceled.WorkspaceTransferReceive)
				require.Equal(t, protocol.WorkspaceTransferReceiveCanceled, canceled.WorkspaceTransferReceive.State)
			} else {
				require.NoError(t, sender.ApplyAnswer(ctx, webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: answer.SDP.SDP}))
				sendErr := sender.Send(ctx, workspacetransfer.Source{Manifest: manifest, Reader: source})
				if tc.name == "integrity" {
					require.Error(t, sendErr, "wrong digest cannot receive a staging acknowledgment")
				} else {
					require.NoError(t, sendErr, "transport acknowledgment also precedes a collision receipt")
				}
			}
			var receipt *protocol.WorkspaceTransferReceiveResult
			require.Eventually(t, func() bool {
				result := relay(command)
				receipt = result.WorkspaceTransferReceive
				return result.Error == "" && receipt != nil && receipt.State != protocol.WorkspaceTransferReceiving
			}, 5*time.Second, 25*time.Millisecond)
			require.Equal(t, tc.state, receipt.State, receipt.Error)
			require.False(t, receipt.ExpiresAt.Before(answer.ExpiresAt.Add(protocol.WorkspaceHandoffReceiptGrace)),
				"the target dropped its receipt before the API's recovery window closed")
			require.Nil(t, receipt.SDP)
			entries, err := os.ReadDir(filepath.Join(destination, ".multica", "workspace-handoff"))
			require.NoError(t, err)
			require.Empty(t, entries, "staging files remain after the terminal receipt")
			unchanged, err := os.ReadFile(sourcePath)
			require.NoError(t, err)
			require.Equal(t, manifest.SHA256, sha256.Sum256(unchanged))
			switch tc.name {
			case "published":
				placed, err := os.ReadFile(path)
				require.NoError(t, err)
				require.Equal(t, manifest.Size, int64(len(placed)))
				require.Equal(t, manifest.SHA256, sha256.Sum256(placed))
				stageRecord := workspaceReceiveTestStagePath(runtime, command)
				require.NoFileExists(t, stageRecord)
				require.NoError(t, os.WriteFile(stageRecord, publishedStageRecord, 0o600))
				restartWorkspaceTransferTestRuntime(t, runtime)
				require.Eventually(t, func() bool {
					_, err := os.Lstat(stageRecord)
					return os.IsNotExist(err)
				}, 3*time.Second, 20*time.Millisecond)
				stillPublished, err := os.ReadFile(path)
				require.NoError(t, err)
				require.Equal(t, placed, stillPublished)
				testWorkspaceReceiveReceiptBinding(t, relay, command)
				recovered := relay(command)
				require.Empty(t, recovered.Error)
				require.Equal(t, receipt, recovered.WorkspaceTransferReceive)
				receiptPath := workspaceReceiveTestReceiptPath(runtime, command)
				proof := command
				proof.WorkspaceTransferReceive = &protocol.WorkspaceTransferReceiveCommand{
					SessionID: answer.SessionID, RecoverReceiptOnly: true,
				}
				persistedProof := relay(proof)
				require.Empty(t, persistedProof.Error)
				require.Equal(t, receipt, persistedProof.WorkspaceTransferReceive)
				require.NoError(t, os.Remove(receiptPath))
				fromPublication := relay(proof)
				require.Empty(t, fromPublication.Error)
				require.Equal(t, receipt, fromPublication.WorkspaceTransferReceive)
				require.NoFileExists(t, receiptPath)
				command.Action = protocol.WorkspaceTransferReceiveCancel
				result := relay(command)
				require.Empty(t, result.Error)
				require.NotNil(t, result.WorkspaceTransferReceive)
				require.Equal(t, protocol.WorkspaceTransferReceivePublished, result.WorkspaceTransferReceive.State)
				require.NoError(t, os.Remove(receiptPath))
				require.NoError(t, os.Rename(path, path+".original"))
				missing := relay(command)
				require.Equal(t, errWorkspaceReceiveSession.Error(), missing.Error)
				require.NoError(t, os.WriteFile(path, placed, 0o600))
				replaced := relay(command)
				require.Equal(t, errWorkspaceReceiveSession.Error(), replaced.Error)
				require.Nil(t, replaced.WorkspaceTransferReceive)
			case "late_collision":
				require.Equal(t, "workspace transfer destination already exists", receipt.Error)
				newSender, newOffer, err := workspacetransfer.NewOffer(ctx, webrtc.Configuration{})
				require.NoError(t, err)
				defer newSender.Close()
				retry := relay(receiveTestOffer(root, newOffer, manifest))
				require.Equal(t, "workspace transfer destination already exists", retry.Error)
				require.Nil(t, retry.WorkspaceTransferReceive, "an occupied target must reject a new attempt before answering")
				staging, err := os.ReadDir(filepath.Join(destination, ".multica", "workspace-handoff"))
				require.NoError(t, err)
				require.Empty(t, staging, "the rejected offer must not create staging files")
				remaining, err := os.ReadFile(path)
				require.NoError(t, err)
				require.Equal(t, "existing destination", string(remaining))
			case "destination_rebound":
				require.NoFileExists(t, path)
				require.NoFileExists(t, filepath.Join(replacement, command.RelativePath))
			case "integrity", "canceled", "canceled_in_flight":
				require.NoFileExists(t, path)
			}
			t.Logf("publication=%s source_sha256=%x target_exists=%t staging_entries=%d", receipt.State, manifest.SHA256,
				tc.name == "published" || tc.name == "late_collision", len(entries))
		})
	}
}

func workspaceReceiveTestReceiptPath(runtime *Daemon, status protocol.LocalReviewCommand) string {
	bootstrap := runtime.environmentProcess.bootstrap
	scope := workspaceReceiveScope{workspace: status.WorkspaceID, runtime: status.RuntimeID, actor: status.ActorID,
		task: status.TaskID, resource: status.ProjectResourceID, root: status.DirectoryRoot, path: status.Path,
		relative: status.RelativePath, kind: status.Scope, folder: protocol.IsWorkspaceFolderHandoffReceiveAction(status.Action)}
	return filepath.Join(filepath.Dir(runtimeproc.RecordPath(bootstrap.Root, bootstrap.Identity.Scope)), "handoff-receipts",
		scope.receiptName(status.WorkspaceTransferReceive.SessionID))
}

func workspaceReceiveTestStagePath(runtime *Daemon, status protocol.LocalReviewCommand) string {
	receipt := workspaceReceiveTestReceiptPath(runtime, status)
	return filepath.Join(filepath.Dir(filepath.Dir(receipt)), "receive-staging", filepath.Base(receipt))
}

func TestWorkspaceReceiveCleansStageAfterMidTransferProcessExit(t *testing.T) {
	if !workspacefiles.SupportsHandoff() {
		t.Skip("platform does not support anchored workspace handoff")
	}
	for _, folder := range []bool{false, true} {
		name := "file"
		if folder {
			name = "folder"
		}
		t.Run(name, func(t *testing.T) {
			runtime, relay := workspaceTransferTestRuntime(t, "rt-leader", "mid-transfer-receiver")
			root := t.TempDir()
			ctx, stop := context.WithTimeout(t.Context(), 20*time.Second)
			defer stop()
			newOffer := workspacetransfer.NewOffer
			if folder {
				newOffer = workspacetransfer.NewFolderOffer
			}
			sender, offer, err := newOffer(ctx, webrtc.Configuration{})
			require.NoError(t, err)
			defer sender.Close()
			content := bytes.Repeat([]byte("partial!"), 16<<10)
			manifest := workspacetransfer.Manifest{Size: int64(len(content)), SHA256: sha256.Sum256(content)}
			command := receiveTestOffer(root, offer, manifest)
			if folder {
				command = folderHandoffReceiveOffer(root, "destination", *command.WorkspaceTransferReceive.SDP, manifest.Size, command.WorkspaceTransferReceive.SHA256)
				command.RuntimeID = "rt-leader"
			}
			instance := protocol.LocalReviewInstance(strings.Repeat("A", 26))
			command.WorkspaceTransferReceive.ClaimantInstance = instance
			command.WorkspaceTransferReceive.RequireClaimantInstance = true
			result := relay(command)
			require.Empty(t, result.Error)
			answer := result.WorkspaceTransferReceive
			require.NotNil(t, answer)
			require.Equal(t, instance, protocol.WorkspaceDownloadSessionInstance(answer.SessionID))
			require.NoError(t, sender.ApplyAnswer(ctx, webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: answer.SDP.SDP}))
			rest, release := io.Pipe()
			defer rest.Close()
			defer release.Close()
			sent := make(chan error, 1)
			go func() {
				sent <- sender.Send(ctx, workspacetransfer.Source{Manifest: manifest, Reader: io.MultiReader(bytes.NewReader(content[:64<<10]), rest)})
			}()
			command.Action = protocol.WorkspaceTransferReceiveStatus
			if folder {
				command.Action = protocol.WorkspaceFolderHandoffReceiveStatus
			}
			command.WorkspaceTransferReceive = &protocol.WorkspaceTransferReceiveCommand{SessionID: answer.SessionID}
			require.Eventually(t, func() bool {
				status := relay(command).WorkspaceTransferReceive
				return status != nil && status.State == protocol.WorkspaceTransferReceiving && status.Progress != nil && status.Progress.ReceivedBytes == 64<<10
			}, 5*time.Second, 25*time.Millisecond)
			stages := filepath.Join(root, protocol.WorkspaceHandoffStagingNamespace)
			entries, err := os.ReadDir(stages)
			require.NoError(t, err)
			require.Len(t, entries, 1)
			proof := command
			proof.WorkspaceTransferReceive = &protocol.WorkspaceTransferReceiveCommand{
				SessionID: answer.SessionID, RecoverReceiptOnly: true,
			}
			require.Equal(t, errWorkspaceReceiveSession.Error(), relay(proof).Error)
			reclaim := proof
			reclaim.WorkspaceTransferReceive = &protocol.WorkspaceTransferReceiveCommand{
				SessionID: answer.SessionID, RecoverReceiptOnly: true, ReclaimAfterRestart: true,
			}
			require.Equal(t, errWorkspaceReceiveSession.Error(), relay(reclaim).Error)
			active := relay(command)
			require.Empty(t, active.Error)
			require.NotNil(t, active.WorkspaceTransferReceive)
			require.Equal(t, protocol.WorkspaceTransferReceiving, active.WorkspaceTransferReceive.State)
			stageRecord := workspaceReceiveTestStagePath(runtime, command)
			if folder {
				data, err := os.ReadFile(stageRecord)
				require.NoError(t, err)
				var marker workspaceReceiveStageRecord
				require.NoError(t, json.Unmarshal(data, &marker))
				marker.ExpiresAt = time.Now().Add(-time.Hour)
				data, err = json.Marshal(marker)
				require.NoError(t, err)
				require.NoError(t, os.WriteFile(stageRecord, data, 0o600))
			}
			restartWorkspaceTransferTestRuntime(t, runtime)
			require.Eventually(t, func() bool {
				entries, err := os.ReadDir(stages)
				_, markerErr := os.Lstat(stageRecord)
				return err == nil && len(entries) == 0 && os.IsNotExist(markerErr)
			}, 3*time.Second, 20*time.Millisecond, "reclaim must finish without any status request")
			wrong := reclaim
			wrong.ActorID = "different-actor"
			require.Equal(t, errWorkspaceReceiveSession.Error(), relay(wrong).Error)
			if folder {
				require.Equal(t, errWorkspaceReceiveSession.Error(), relay(reclaim).Error)
			} else {
				require.Eventually(t, func() bool {
					result = relay(proof)
					return result.Error == "" && result.WorkspaceTransferReceive != nil &&
						result.WorkspaceTransferReceive.State == protocol.WorkspaceTransferReceiveFailed
				}, 3*time.Second, 20*time.Millisecond)
				require.Nil(t, result.WorkspaceTransferReceive.Progress)
				require.Equal(t, result.WorkspaceTransferReceive, relay(command).WorkspaceTransferReceive)
			}
			_, err = os.Lstat(filepath.Join(root, command.RelativePath))
			require.ErrorIs(t, err, os.ErrNotExist)
			require.NoError(t, release.CloseWithError(context.Canceled))
			select {
			case err := <-sent:
				require.Error(t, err)
			case <-ctx.Done():
				t.Fatal("sender remained active after the receiver exited")
			}
		})
	}
}

func cancelAfterPartialReceive(
	t *testing.T, ctx context.Context, relay func(protocol.LocalReviewCommand) protocol.LocalReviewResult,
	command protocol.LocalReviewCommand, sender *workspacetransfer.Sender, answer string,
	manifest workspacetransfer.Manifest, source io.Reader, destination string,
) {
	t.Helper()
	require.NoError(t, sender.ApplyAnswer(ctx, webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: answer}))
	remainder, resume := io.Pipe()
	defer remainder.Close()
	defer resume.Close()
	sent := make(chan error, 1)
	go func() {
		sent <- sender.Send(ctx, workspacetransfer.Source{
			Manifest: manifest,
			Reader:   io.MultiReader(io.LimitReader(source, 64<<10), remainder),
		})
	}()
	stage := filepath.Join(destination, ".multica", "workspace-handoff")
	require.Eventually(t, func() bool {
		entries, err := os.ReadDir(stage)
		if err != nil || len(entries) != 1 {
			return false
		}
		info, err := entries[0].Info()
		return err == nil && info.Size() > 0 && info.Size() < manifest.Size
	}, 5*time.Second, 25*time.Millisecond)

	require.Eventually(t, func() bool {
		status := relay(command).WorkspaceTransferReceive
		return status != nil && status.State == protocol.WorkspaceTransferReceiving &&
			status.Progress != nil && status.Progress.ReceivedBytes == 64<<10 && status.Progress.TotalBytes == manifest.Size
	}, 5*time.Second, 25*time.Millisecond)
	command.Action = protocol.WorkspaceTransferReceiveCancel
	result := relay(command)
	require.Empty(t, result.Error)
	require.NotNil(t, result.WorkspaceTransferReceive)
	require.Equal(t, protocol.WorkspaceTransferReceiveCanceled, result.WorkspaceTransferReceive.State)
	require.Nil(t, result.WorkspaceTransferReceive.Progress)
	require.NoError(t, resume.CloseWithError(context.Canceled))
	select {
	case err := <-sent:
		require.Error(t, err)
	case <-ctx.Done():
		t.Fatal("sender remained active after the receiver canceled")
	}
}

func receiveTestOffer(root string, offer webrtc.SessionDescription, manifest workspacetransfer.Manifest) protocol.LocalReviewCommand {
	return protocol.LocalReviewCommand{
		ID: "download", ClaimToken: "receive-claim", Action: protocol.WorkspaceTransferReceiveOffer,
		WorkspaceID: "ws-leader", RuntimeID: "rt-leader", ProjectResourceID: "resource", ActorID: "actor",
		Path: root, DirectoryRoot: root, RelativePath: "destination.bin",
		WorkspaceTransferReceive: &protocol.WorkspaceTransferReceiveCommand{
			SDP:  &protocol.MirrorSessionDescription{Type: "offer", SDP: offer.SDP},
			Size: &manifest.Size, SHA256: hex.EncodeToString(manifest.SHA256[:]),
		},
	}
}

func testWorkspaceReceiveOfferBinding(t *testing.T, relay func(protocol.LocalReviewCommand) protocol.LocalReviewResult, command protocol.LocalReviewCommand) {
	t.Helper()
	escaped := t.TempDir()
	require.NoError(t, os.Symlink(escaped, filepath.Join(command.Path, "escape")))
	for _, invalid := range []struct {
		name   string
		change func(*protocol.LocalReviewCommand)
	}{
		{"workspace", func(c *protocol.LocalReviewCommand) { c.WorkspaceID = "other-workspace" }},
		{"actor", func(c *protocol.LocalReviewCommand) { c.ActorID = "" }},
		{"project_root", func(c *protocol.LocalReviewCommand) { c.DirectoryRoot = escaped }},
		{"root_missing", func(c *protocol.LocalReviewCommand) { c.DirectoryRoot = "" }},
		{"task_binding", func(c *protocol.LocalReviewCommand) {
			c.TaskID, c.ProjectResourceID, c.DirectoryRoot = "other-task", "", ""
		}},
		{"relative_escape", func(c *protocol.LocalReviewCommand) { c.RelativePath = "../destination.bin" }},
		{"symlink_escape", func(c *protocol.LocalReviewCommand) { c.RelativePath = "escape/destination.bin" }},
		{"missing_manifest_size", func(c *protocol.LocalReviewCommand) { c.WorkspaceTransferReceive.Size = nil }},
		{"malformed_sdp", func(c *protocol.LocalReviewCommand) { c.WorkspaceTransferReceive.SDP.SDP = "malformed" }},
	} {
		t.Run("invalid_offer_"+invalid.name, func(t *testing.T) {
			changed := command
			signal, description := *command.WorkspaceTransferReceive, *command.WorkspaceTransferReceive.SDP
			signal.SDP = &description
			changed.WorkspaceTransferReceive = &signal
			invalid.change(&changed)
			result := relay(changed)
			require.NotEmpty(t, result.Error)
			require.Nil(t, result.WorkspaceTransferReceive)
			require.NoFileExists(t, filepath.Join(escaped, "destination.bin"))
			require.NoFileExists(t, filepath.Join(command.Path, "destination.bin"))
		})
	}
}

func testWorkspaceReceiveReceiptBinding(t *testing.T, relay func(protocol.LocalReviewCommand) protocol.LocalReviewResult, command protocol.LocalReviewCommand) {
	t.Helper()
	for _, invalid := range []struct {
		name   string
		change func(*protocol.LocalReviewCommand)
	}{
		{"actor", func(c *protocol.LocalReviewCommand) { c.ActorID = "other-actor" }},
		{"resource", func(c *protocol.LocalReviewCommand) { c.ProjectResourceID = "other-resource" }},
		{"destination", func(c *protocol.LocalReviewCommand) { c.RelativePath = "different.bin" }},
		{"session", func(c *protocol.LocalReviewCommand) { c.WorkspaceTransferReceive.SessionID = "different" }},
	} {
		t.Run("invalid_receipt_"+invalid.name, func(t *testing.T) {
			changed := command
			signal := *command.WorkspaceTransferReceive
			changed.WorkspaceTransferReceive = &signal
			invalid.change(&changed)
			for _, action := range []string{protocol.WorkspaceTransferReceiveStatus, protocol.WorkspaceTransferReceiveCancel} {
				changed.Action = action
				result := relay(changed)
				require.NotEmpty(t, result.Error)
				require.Nil(t, result.WorkspaceTransferReceive)
			}
		})
	}
}
