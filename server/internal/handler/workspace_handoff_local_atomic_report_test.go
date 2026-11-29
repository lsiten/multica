//go:build linux || darwin

package handler

import (
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/multica-ai/multica/server/internal/daemon/workspacefiles"
	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/stretchr/testify/require"
)

func TestWorkspaceHandoffHTTPLocalAtomicMoveRecoversAfterRelayLoss(t *testing.T) {
	t.Run("late original receipt", func(t *testing.T) { verifyWorkspaceHandoffAtomicRecovery(t, false) })
	t.Run("durable filesystem proof", func(t *testing.T) { verifyWorkspaceHandoffAtomicRecovery(t, true) })
}

func verifyWorkspaceHandoffAtomicRecovery(t *testing.T, probe bool) {
	t.Helper()
	f := newWorkspaceHandoffLocalFixture(t, true)
	dbfx.Exec(t, "UPDATE agent_runtime SET metadata=jsonb_set(metadata, '{capabilities}', (metadata->'capabilities') || jsonb_build_array($2::text)) WHERE id=$1",
		f.source.runtime, protocol.DaemonCapabilityWorkspaceLocalAtomicMoveV1)
	otherRuntime := dbfx.Runtime(t, "other runtime on move host", testutil.Cols{
		"daemon_id": f.source.host, "runtime_mode": "local", "provider": "codex",
		"last_seen_at": testutil.Raw("now() - interval '1 minute'"),
	})
	dbfx.Cleanup(t, "DELETE FROM workspace_file_operation WHERE workspace_id=$1 AND command_id IN ($2, $3)", testWorkspaceID,
		"workspace-handoff-atomic:"+f.input.ID+":source", "workspace-handoff-atomic:"+f.input.ID+":destination")
	targetPath := f.input.Destination.RelativePath
	runtime, err := f.handler.Queries.GetAgentRuntime(f.ctx, parseUUID(f.source.runtime))
	require.NoError(t, err)
	destination := newWorkspaceFileDirectory(runtime, DocumentCommentResource{
		WorkDir: f.destination.path, OwnerKind: "project_resource", OwnerID: f.destination.resource,
		ProjectID: f.destination.project, RuntimeID: f.destination.runtime, ProjectResourceID: f.destination.resource,
		Kind: "workspace_file",
	})
	dbfx.Cleanup(t, "DELETE FROM workspace_file_resource WHERE workspace_id=$1 AND directory_key=$2", testWorkspaceID, destination.key)
	payload := []byte("the inode already moved, but the original relay is gone")
	sourcePath := filepath.Join(f.source.path, "source.bin")
	require.NoError(t, os.WriteFile(sourcePath, payload, 0o600))
	before, err := os.Stat(sourcePath)
	require.NoError(t, err)

	post := f.async(http.MethodPost, "?intent=move", f.input)
	command := f.claim(f.source, protocol.WorkspaceLocalHandoffCopy)
	require.True(t, command.WorkspaceLocalHandoff.AttemptAtomicMove)
	from := openWorkspaceHandoffTestRoot(t, f.source.path)
	to := openWorkspaceHandoffTestRoot(t, f.destination.path)
	var proof workspacefiles.HandoffMoveProof
	paths := workspacefiles.HandoffMovePaths{
		Source:      workspacefiles.HandoffPath{Root: from, Path: command.RelativePath},
		Destination: workspacefiles.HandoffPath{Root: to, Path: targetPath},
	}
	moved, err := workspacefiles.MoveHandoffChecked(f.ctx, workspacefiles.HandoffMoveRequest{
		Source: paths.Source, Destination: paths.Destination,
		Record: func(marker workspacefiles.HandoffMoveProof) error { proof = marker; return nil },
	})
	require.NoError(t, err)

	// Drop the origin's volatile exchange after the filesystem move but before its report.
	relay := f.handler.localReviewRelay
	relay.mu.Lock()
	exchange := relay.pending[command.ID]
	if exchange != nil {
		delete(relay.pending, command.ID)
		close(exchange.response)
	}
	relay.mu.Unlock()
	require.NotNil(t, exchange)
	f.expect(<-post, http.StatusOK, workspaceHandoffUnknown)
	f.replica = workspaceHandoffTestHandler()
	f.http = workspaceHandoffTestRouter(f.replica)
	result := protocol.LocalReviewResult{WorkspaceLocalHandoff: &protocol.WorkspaceLocalHandoffResult{Moved: true, Bytes: moved.Bytes}}
	for _, attempt := range []struct{ runtime, token string }{
		{f.source.runtime, strings.Repeat("0", 32)},
		{otherRuntime, command.ClaimToken},
	} {
		result.ClaimToken = attempt.token
		req := newDaemonTokenRequest(http.MethodPost, "/relay/result", result, testWorkspaceID, f.source.host)
		testutil.Call(t, f.replica.ReportLocalReviewRelay, testutil.WithURLParams(req,
			"runtimeId", attempt.runtime, "commandId", command.ID)).Want(http.StatusGone)
	}
	f.expect(f.call(http.MethodGet, f.idPath(), nil), http.StatusOK, workspaceHandoffUnknown)
	busy := func(root string) bool {
		pending, err := f.replica.Queries.WorkspaceFileOperationOverlaps(f.ctx, db.WorkspaceFileOperationOverlapsParams{
			WorkspaceID: destination.workspaceID, HostKey: destination.hostKey, RootPath: root,
		})
		require.NoError(t, err)
		return pending
	}
	require.True(t, busy(f.source.path))
	require.True(t, busy(f.destination.path))
	if probe {
		dbfx.Exec(t, "UPDATE agent_runtime SET metadata=jsonb_set(metadata, '{capabilities}', (metadata->'capabilities') || jsonb_build_array($2::text)) WHERE id=$1",
			f.source.runtime, protocol.DaemonCapabilityWorkspaceLocalMoveProofV1)
		get := f.async(http.MethodGet, f.idPath(), nil)
		query := f.claim(f.source, protocol.WorkspaceLocalHandoffRecoverMove)
		require.Equal(t, command.CommandID, query.CommandID)
		require.Equal(t, command.RelativePath, query.RelativePath)
		require.Equal(t, command.WorkspaceLocalHandoff, query.WorkspaceLocalHandoff)
		recovered, ok := workspacefiles.ConfirmHandoffMove(paths, proof)
		require.True(t, ok)
		f.report(f.source, query, protocol.LocalReviewResult{WorkspaceLocalHandoff: &protocol.WorkspaceLocalHandoffResult{Moved: true, Bytes: recovered.Bytes}})
		f.expect(<-get, http.StatusOK, workspaceHandoffMoved)
	} else {
		f.report(f.source, command, result)
		f.report(f.source, command, result)
	}
	receipt := f.expect(f.call(http.MethodGet, f.idPath(), nil), http.StatusOK, workspaceHandoffMoved)
	require.JSONEq(t, receipt, f.expect(f.call(http.MethodPost, "?intent=move", f.input), http.StatusOK, workspaceHandoffMoved))
	require.False(t, busy(f.source.path))
	require.False(t, busy(f.destination.path))
	source, err := f.replica.Queries.GetWorkspaceFileResourceByID(f.ctx, db.GetWorkspaceFileResourceByIDParams{
		WorkspaceID: destination.workspaceID, ID: parseUUID(f.input.Source.FileID),
	})
	require.NoError(t, err)
	require.Equal(t, "detached", source.State)
	target, err := f.replica.Queries.GetWorkspaceFileActivePath(f.ctx, db.GetWorkspaceFileActivePathParams{
		WorkspaceID: destination.workspaceID, DirectoryKey: destination.key, PathKey: workspaceFileDigest(targetPath),
	})
	require.NoError(t, err)
	require.Equal(t, targetPath, target.RelativePath)
	after, err := os.Stat(filepath.Join(f.destination.path, targetPath))
	require.NoError(t, err)
	require.True(t, os.SameFile(before, after))
	f.requireNoPendingHandoffProbe(f.source)
}
