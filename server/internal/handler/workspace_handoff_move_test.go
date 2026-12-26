//go:build linux || darwin

package handler

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"github.com/multica-ai/multica/server/internal/auth"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/google/uuid"
	"github.com/multica-ai/multica/server/internal/daemon/workspacefiles"
	"github.com/multica-ai/multica/server/internal/workspacetransfer"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/stretchr/testify/require"
)

func TestWorkspaceHandoffMovePreconditionsAndReplay(t *testing.T) {
	for _, tc := range []struct {
		name, state, code string
		status            int
		sameDaemon        bool
	}{
		{"moved_cross_host", workspaceHandoffMoved, "", http.StatusOK, false},
		{"moved_same_host", workspaceHandoffMoved, "", http.StatusOK, true},
		{"source_rewritten", workspaceHandoffCopied, "workspace_handoff_source_rejected", http.StatusConflict, false},
		{"target_removed", workspaceHandoffCopied, "workspace_handoff_destination_unverified", http.StatusConflict, false},
		{"target_rewritten", workspaceHandoffCopied, "workspace_handoff_destination_unverified", http.StatusConflict, false},
		{"source_receipt_interrupted", workspaceHandoffUnknown, "workspace_handoff_source_unconfirmed", http.StatusOK, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var f *workspaceHandoffHTTPFixture
			if tc.sameDaemon {
				f = newWorkspaceHandoffLocalFixture(t, true)
			} else {
				f = newWorkspaceHandoffHTTPFixture(t)
			}
			registerWorkspaceHandoffMoveFixture(f)
			payload := []byte("the verified bytes\x00\xff")
			manifest := workspacetransfer.Manifest{Size: int64(len(payload)), SHA256: sha256.Sum256(payload)}
			digest := hex.EncodeToString(manifest.SHA256[:])
			sourcePath := filepath.Join(f.source.path, "source.bin")
			targetPath := filepath.Join(f.destination.path, f.input.Destination.RelativePath)
			require.NoError(t, os.WriteFile(sourcePath, payload, 0o600))
			completeWorkspaceHandoffMoveFixture(f, manifest, tc.sameDaemon)
			if !tc.sameDaemon {
				require.NoError(t, os.WriteFile(targetPath, payload, 0o600))
			}
			expectedSource := payload
			if tc.name == "source_rewritten" {
				expectedSource = append([]byte(nil), payload...)
				expectedSource[0] = 'T'
				require.NoError(t, os.WriteFile(sourcePath, expectedSource, 0o600))
			}
			expectedTarget := payload
			if tc.name == "target_rewritten" {
				expectedTarget = append([]byte(nil), payload...)
				expectedTarget[0] = 'T'
				require.NoError(t, os.WriteFile(targetPath, expectedTarget, 0o600))
			} else if tc.name == "target_removed" {
				require.NoError(t, os.Remove(targetPath))
			}
			root, err := os.OpenRoot(f.destination.path)
			require.NoError(t, err)
			defer root.Close()
			move := f.async(http.MethodPost, f.idPath()+"/complete-move", nil)
			verify := f.claim(f.destination, protocol.WorkspaceTransferReceiveVerify)
			require.Equal(t, digest, verify.WorkspaceTransferReceive.SHA256)
			err = workspacefiles.VerifyHandoffFile(f.ctx, workspacefiles.HandoffPath{Root: root, Path: verify.RelativePath}, digest)
			if tc.name == "target_removed" || tc.name == "target_rewritten" {
				if tc.name == "target_removed" {
					require.ErrorIs(t, err, os.ErrNotExist)
				} else {
					require.ErrorIs(t, err, workspacefiles.ErrHandoffIntegrity)
				}
				f.report(f.destination, verify, protocol.LocalReviewResult{Error: "destination could not be verified"})
			} else {
				require.NoError(t, err)
				f.report(f.destination, verify, protocol.LocalReviewResult{WorkspaceTransferReceive: &protocol.WorkspaceTransferReceiveResult{
					State: protocol.WorkspaceTransferReceivePublished, SHA256: digest,
				}})
				trash := f.claim(f.source, protocol.WorkspaceVerifiedHandoffTrash)
				require.Equal(t, f.input.Source.FileID, trash.FileOperation.ExpectedFileID)
				require.Equal(t, digest, trash.FileOperation.ExpectedSHA256)
				require.NotEmpty(t, trash.FileOperationID)
				f.report(f.source, trash, runWorkspaceHandoffTrashFixture(t, f, trash, tc.name))
			}
			body := f.expect(<-move, tc.status, tc.state)
			require.Contains(t, body, tc.code)
			if tc.state == workspaceHandoffMoved {
				_, err := os.Lstat(sourcePath)
				require.ErrorIs(t, err, os.ErrNotExist)
			} else {
				original, err := os.ReadFile(sourcePath)
				require.NoError(t, err)
				require.Equal(t, expectedSource, original)
			}
			if tc.name != "target_removed" {
				copied, err := os.ReadFile(targetPath)
				require.NoError(t, err)
				require.Equal(t, expectedTarget, copied)
			}
			if tc.name != "target_removed" && tc.name != "target_rewritten" {
				dbfx.Exec(t, "UPDATE agent_runtime SET status='offline' WHERE id IN ($1, $2)", f.source.runtime, f.destination.runtime)
				if tc.state == workspaceHandoffMoved {
					// Model an interruption after the Trash receipt was saved and before the handoff summary was updated.
					dbfx.Exec(t, "UPDATE workspace_handoff SET destination_binding=destination_binding-'move_state' WHERE workspace_id=$1 AND id=$2", testWorkspaceID, f.input.ID)
					if !tc.sameDaemon {
						const changePath = "UPDATE workspace_file_operation SET result=jsonb_set(result, '{page,path}', to_jsonb($1::text)) WHERE workspace_id=$2 AND command_id=$3"
						commandID := "workspace-handoff-move:" + f.input.ID
						dbfx.Exec(t, changePath, "other.bin", testWorkspaceID, commandID)
						f.expect(f.call(http.MethodGet, f.idPath(), nil), http.StatusOK, workspaceHandoffCopied)
						dbfx.Exec(t, changePath, "source.bin", testWorkspaceID, commandID)
					}
					checked := f.expect(f.call(http.MethodGet, f.idPath(), nil), http.StatusOK, workspaceHandoffMoved)
					require.JSONEq(t, body, checked)
					requireNoWorkspaceHandoffLocalCommands(f)
				}
				replayed := f.expect(f.call(http.MethodPost, f.idPath()+"/complete-move", nil), tc.status, tc.state)
				require.JSONEq(t, body, replayed)
				f.expect(f.call(http.MethodGet, f.idPath(), nil), http.StatusOK, tc.state)
			}
			requireNoWorkspaceHandoffLocalCommands(f)
			t.Logf("POST complete-move=%d state=%s verified SHA=%s; source and target filesystem outcomes checked", tc.status, tc.state, digest)
		})
	}
}

func TestWorkspaceHandoffMoveDoesNotDispatchWhenDestinationIsOffline(t *testing.T) {
	for _, stage := range []string{"before_request", "while_verifying"} {
		t.Run(stage, func(t *testing.T) {
			f := newWorkspaceHandoffHTTPFixture(t)
			registerWorkspaceHandoffMoveFixture(f)
			payload := []byte("verified copy")
			manifest := workspacetransfer.Manifest{Size: int64(len(payload)), SHA256: sha256.Sum256(payload)}
			source := filepath.Join(f.source.path, "source.bin")
			target := filepath.Join(f.destination.path, f.input.Destination.RelativePath)
			require.NoError(t, os.WriteFile(source, payload, 0o600))
			completeWorkspaceHandoffMoveFixture(f, manifest, false)
			require.NoError(t, os.WriteFile(target, payload, 0o600))
			path := f.idPath() + "/complete-move"
			var response *httptest.ResponseRecorder
			if stage == "while_verifying" {
				move := f.async(http.MethodPost, path, nil)
				verify := f.claim(f.destination, protocol.WorkspaceTransferReceiveVerify)
				digest := hex.EncodeToString(manifest.SHA256[:])
				require.Equal(t, digest, verify.WorkspaceTransferReceive.SHA256)
				dbfx.Exec(t, "UPDATE agent_runtime SET status='offline' WHERE id=$1", f.destination.runtime)
				f.report(f.destination, verify, protocol.LocalReviewResult{WorkspaceTransferReceive: &protocol.WorkspaceTransferReceiveResult{
					State: protocol.WorkspaceTransferReceivePublished, SHA256: digest,
				}})
				response = <-move
			} else {
				dbfx.Exec(t, "UPDATE agent_runtime SET status='offline' WHERE id=$1", f.destination.runtime)
				response = f.call(http.MethodPost, path, nil)
			}
			require.Equal(t, http.StatusConflict, response.Code, response.Body.String())
			for _, location := range []string{source, target} {
				remaining, err := os.ReadFile(location)
				require.NoError(t, err)
				require.Equal(t, payload, remaining)
			}
			requireNoWorkspaceHandoffLocalCommands(f)
		})
	}
}

func TestWorkspaceHandoffMoveDeniesUnconfirmedTargetAndOtherActor(t *testing.T) {
	f := newWorkspaceHandoffHTTPFixture(t)
	registerWorkspaceHandoffMoveFixture(f)
	f.startSimulatedPeers()
	original := filepath.Join(f.source.path, "source.bin")
	require.NoError(t, os.WriteFile(original, []byte("unchanged"), 0o600))
	path := f.idPath() + "/complete-move"
	r := f.call(http.MethodPost, path, nil)
	require.Equal(t, http.StatusConflict, r.Code, r.Body.String())
	require.Contains(t, r.Body.String(), "workspace_handoff_move_requires_copy")
	other := dbfx.User(t, "other move actor", "move-"+uuid.NewString()+"@example.test")
	dbfx.Member(t, testWorkspaceID, other, "member")
	user, err := f.handler.Queries.GetUser(f.ctx, parseUUID(other))
	require.NoError(t, err)
	token, err := f.handler.issueJWT(user, auth.SessionClientLoginToken)
	require.NoError(t, err)
	request := f.request(http.MethodPost, path, nil)
	request.Header.Set("Authorization", "Bearer "+token)
	response := httptest.NewRecorder()
	f.http.ServeHTTP(response, request)
	require.Equal(t, http.StatusNotFound, response.Code)
	body, err := os.ReadFile(original)
	require.NoError(t, err)
	require.Equal(t, "unchanged", string(body))
	requireNoWorkspaceHandoffLocalCommands(f)

	status := f.async(http.MethodGet, f.idPath(), nil)
	command := f.claim(f.destination, protocol.WorkspaceTransferReceiveStatus)
	f.report(f.destination, command, workspaceHandoffTestReceipt(protocol.WorkspaceTransferReceivePublished))
	f.expect(<-status, http.StatusOK, workspaceHandoffCopied)
	dbfx.Exec(t, "UPDATE agent_runtime SET owner_id=$1 WHERE id=$2", other, f.source.runtime)
	r = f.call(http.MethodPost, path, nil)
	require.Equal(t, http.StatusNotFound, r.Code, r.Body.String())
	body, err = os.ReadFile(original)
	require.NoError(t, err)
	require.Equal(t, "unchanged", string(body))
	requireNoWorkspaceHandoffLocalCommands(f)
	t.Log("unconfirmed publication, another actor, and revoked source ownership each prevented a move")
}

func registerWorkspaceHandoffMoveFixture(f *workspaceHandoffHTTPFixture) {
	f.t.Helper()
	for _, runtime := range []string{f.source.runtime, f.destination.runtime} {
		dbfx.Exec(f.t, `UPDATE agent_runtime SET metadata = jsonb_set(metadata, '{capabilities}', (metadata->'capabilities') || jsonb_build_array($1::text)) WHERE id=$2`, protocol.DaemonCapabilityWorkspaceVerifiedMoveV1, runtime)
	}
	dbfx.Cleanup(f.t, "DELETE FROM workspace_file_operation WHERE workspace_id=$1 AND command_id=$2", testWorkspaceID, "workspace-handoff-move:"+f.input.ID)
}

func completeWorkspaceHandoffMoveFixture(f *workspaceHandoffHTTPFixture, manifest workspacetransfer.Manifest, local bool) {
	f.t.Helper()
	if local {
		start := f.async(http.MethodPost, "", f.input)
		command := f.claim(f.source, protocol.WorkspaceLocalHandoffCopy)
		copied, err := copyFixtureWorkspaceHandoff(f, command)
		require.NoError(f.t, err)
		f.report(f.source, command, protocol.LocalReviewResult{WorkspaceLocalHandoff: &protocol.WorkspaceLocalHandoffResult{Bytes: copied.Bytes, SHA256: hex.EncodeToString(copied.SHA256[:])}})
		f.expect(<-start, http.StatusOK, workspaceHandoffCopied)
		return
	}
	f.startSimulatedPeersWithManifest(manifest)
	status := f.async(http.MethodGet, f.idPath(), nil)
	command := f.claim(f.destination, protocol.WorkspaceTransferReceiveStatus)
	f.report(f.destination, command, workspaceHandoffTestReceipt(protocol.WorkspaceTransferReceivePublished))
	f.expect(<-status, http.StatusOK, workspaceHandoffCopied)
}

func runWorkspaceHandoffTrashFixture(t *testing.T, f *workspaceHandoffHTTPFixture, command protocol.LocalReviewCommand, scenario string) protocol.LocalReviewResult {
	t.Helper()
	if scenario == "source_receipt_interrupted" {
		return protocol.LocalReviewResult{Error: "source receipt unavailable", EffectsUnknown: true}
	}
	working, err := os.OpenRoot(command.Path)
	require.NoError(t, err)
	defer working.Close()
	storage, err := os.OpenRoot(t.TempDir())
	require.NoError(t, err)
	defer storage.Close()
	result, err := workspacefiles.Apply(f.ctx, workspacefiles.Scope{Working: working, Storage: storage}, workspacefiles.Request{
		CommandID: command.CommandID, OperationID: command.FileOperationID, ActorID: command.ActorID, Operation: *command.FileOperation,
	})
	if scenario == "source_rewritten" {
		require.ErrorIs(t, err, workspacefiles.ErrHandoffIntegrity)
		return protocol.LocalReviewResult{Error: "source changed", FileOperationRejected: true}
	}
	require.NoError(t, err)
	trash, err := workspacefiles.ListTrash(f.ctx, workspacefiles.Scope{Working: working, Storage: storage}, workspacefiles.TrashPageRequest{Limit: 10})
	require.NoError(t, err)
	require.Len(t, trash.Entries, 1)
	require.Equal(t, command.CommandID, trash.Entries[0].RecoveryID)
	page, err := json.Marshal(result)
	require.NoError(t, err)
	return protocol.LocalReviewResult{Page: page}
}
