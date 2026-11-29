//go:build linux || darwin

package handler

import (
	"encoding/hex"
	"net/http"
	"os"
	"path/filepath"
	"testing"

	"github.com/multica-ai/multica/server/internal/daemon/workspacefiles"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/stretchr/testify/require"
)

func TestWorkspaceHandoffHTTPLocalMoveReservesAndSettlesBothDirectories(t *testing.T) {
	for _, scenario := range []struct {
		name        string
		directory   bool
		fallback    bool
		unsupported bool
		replicated  bool
		uncertain   bool
	}{
		{name: "file"},
		{name: "folder", directory: true},
		{name: "copy fallback", fallback: true},
		{name: "older runtime", fallback: true, unsupported: true},
		{name: "redis replicas", replicated: true},
		{name: "unconfirmed effects", uncertain: true},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			f := newWorkspaceHandoffLocalFixture(t, true)
			if scenario.replicated {
				f.replica = workspaceHandoffTestHandler()
				enableWorkspaceRelayAcrossRedis(t, f.handler, f.replica)
			}
			if !scenario.unsupported {
				dbfx.Exec(t, "UPDATE agent_runtime SET metadata=jsonb_set(metadata, '{capabilities}', (metadata->'capabilities') || jsonb_build_array($2::text, $3::text)) WHERE id=$1",
					f.source.runtime, protocol.DaemonCapabilityWorkspaceLocalAtomicMoveV1, protocol.DaemonCapabilityWorkspaceVerifiedFolderMoveV1)
			}
			if scenario.directory {
				f.input.PrepareFolderMove = true
				dbfx.Exec(t, "UPDATE workspace_file_resource SET directory=true WHERE id=$1", f.input.Source.FileID)
			}
			runtime, err := f.handler.Queries.GetAgentRuntime(f.ctx, parseUUID(f.source.runtime))
			require.NoError(t, err)
			dir := func(side workspaceHandoffTestSide) workspaceFileDirectory {
				return newWorkspaceFileDirectory(runtime, DocumentCommentResource{
					WorkDir: side.path, OwnerKind: "project_resource", OwnerID: side.resource, ProjectID: side.project,
					RuntimeID: side.runtime, ProjectResourceID: side.resource, Kind: "workspace_file",
				})
			}
			source, destination := dir(f.source), dir(f.destination)
			dbfx.Cleanup(t, "DELETE FROM workspace_file_operation WHERE workspace_id=$1 AND command_id IN ($2, $3)", testWorkspaceID,
				"workspace-handoff-atomic:"+f.input.ID+":source", "workspace-handoff-atomic:"+f.input.ID+":destination")
			dbfx.Cleanup(t, "DELETE FROM workspace_file_resource WHERE workspace_id=$1 AND directory_key=$2", testWorkspaceID, destination.key)
			stale, err := f.handler.observeWorkspaceFiles(f.ctx, destination, []workspaceFileObservation{
				{Path: f.input.Destination.RelativePath, Directory: scenario.directory},
			}, true)
			require.NoError(t, err)
			leaf := ""
			sourceEntry := filepath.Join(source.root, "source.bin")
			targetEntry := filepath.Join(destination.root, f.input.Destination.RelativePath)
			if scenario.directory {
				leaf = "nested/note"
				require.NoError(t, os.MkdirAll(filepath.Join(sourceEntry, "nested"), 0o700))
			}
			payload := []byte("retains inode at the target")
			require.NoError(t, os.WriteFile(filepath.Join(sourceEntry, leaf), payload, 0o600))
			before, err := os.Stat(sourceEntry)
			require.NoError(t, err)

			post := f.async(http.MethodPost, "?intent=move", f.input)
			command := f.claim(f.source, protocol.WorkspaceLocalHandoffCopy)
			require.Equal(t, !scenario.unsupported, command.WorkspaceLocalHandoff.AttemptAtomicMove)
			busy := func(directory workspaceFileDirectory) bool {
				overlaps, err := f.handler.Queries.WorkspaceFileOperationOverlaps(f.ctx, db.WorkspaceFileOperationOverlapsParams{
					WorkspaceID: directory.workspaceID, HostKey: directory.hostKey, RootPath: directory.root,
				})
				require.NoError(t, err)
				return overlaps
			}
			require.Equal(t, !scenario.unsupported, busy(source))
			require.Equal(t, !scenario.unsupported, busy(destination))
			f.expect(f.call(http.MethodPost, "?intent=move", f.input), http.StatusAccepted, workspaceHandoffStarting)
			if scenario.uncertain {
				f.report(f.source, command, protocol.LocalReviewResult{Error: "unconfirmed filesystem outcome", EffectsUnknown: true})
				wire := f.expect(<-post, http.StatusOK, workspaceHandoffUnknown)
				require.True(t, busy(source))
				require.True(t, busy(destination))
				require.JSONEq(t, wire, f.expect(f.call(http.MethodPost, "?intent=move", f.input), http.StatusOK, workspaceHandoffUnknown))
				f.requireNoPendingHandoffProbe(f.source)
				return
			}
			expectedState := workspaceHandoffMoved
			receipt := &protocol.WorkspaceLocalHandoffResult{Directory: scenario.directory, Bytes: int64(len(payload)), Moved: true}
			if scenario.fallback {
				expectedState = workspaceHandoffCopied
				copied, err := copyFixtureWorkspaceHandoff(f, command)
				require.NoError(t, err)
				receipt.Moved, receipt.SHA256 = false, hex.EncodeToString(copied.SHA256[:])
			} else {
				from := openWorkspaceHandoffTestRoot(t, source.root)
				to := openWorkspaceHandoffTestRoot(t, destination.root)
				moved, err := workspacefiles.MoveHandoffChecked(f.ctx, workspacefiles.HandoffMoveRequest{
					Source:      workspacefiles.HandoffPath{Root: from, Path: command.RelativePath},
					Destination: workspacefiles.HandoffPath{Root: to, Path: f.input.Destination.RelativePath},
				})
				require.NoError(t, err)
				require.Equal(t, moved.Directory, receipt.Directory)
				require.Equal(t, moved.Bytes, receipt.Bytes)
			}
			f.report(f.source, command, protocol.LocalReviewResult{WorkspaceLocalHandoff: receipt})
			wire := f.expect(<-post, http.StatusOK, expectedState)
			require.False(t, busy(source))
			require.False(t, busy(destination))
			if !scenario.unsupported {
				file, err := f.handler.Queries.GetWorkspaceFileResourceByID(f.ctx, db.GetWorkspaceFileResourceByIDParams{
					WorkspaceID: source.workspaceID, ID: parseUUID(f.input.Source.FileID),
				})
				require.NoError(t, err)
				staleDestination, err := f.handler.Queries.GetWorkspaceFileResourceByID(f.ctx, db.GetWorkspaceFileResourceByIDParams{
					WorkspaceID: destination.workspaceID, ID: stale[f.input.Destination.RelativePath].ID,
				})
				require.NoError(t, err)
				require.Equal(t, "retired", staleDestination.State)
				target, err := f.handler.Queries.GetWorkspaceFileActivePath(f.ctx, db.GetWorkspaceFileActivePathParams{
					WorkspaceID: destination.workspaceID, DirectoryKey: destination.key,
					PathKey: workspaceFileDigest(f.input.Destination.RelativePath),
				})
				require.NoError(t, err)
				require.NotEqual(t, staleDestination.ID, target.ID)
				if scenario.fallback {
					require.Equal(t, "active", file.State)
				} else {
					require.Equal(t, "detached", file.State)
				}
			}
			after, err := os.Stat(targetEntry)
			require.NoError(t, err)
			require.Equal(t, !scenario.fallback, os.SameFile(before, after))
			_, err = os.Lstat(sourceEntry)
			if scenario.fallback {
				require.NoError(t, err)
			} else {
				require.ErrorIs(t, err, os.ErrNotExist)
				require.JSONEq(t, wire, f.expect(f.call(http.MethodPost, f.idPath()+"/complete-move", nil), http.StatusOK, expectedState))
			}
			f.http = workspaceHandoffTestRouter(workspaceHandoffTestHandler())
			require.JSONEq(t, wire, f.expect(f.call(http.MethodGet, f.idPath(), nil), http.StatusOK, expectedState))
			require.JSONEq(t, wire, f.expect(f.call(http.MethodPost, "?intent=move", f.input), http.StatusOK, expectedState))
			f.requireNoPendingHandoffProbe(f.source)
		})
	}
}
