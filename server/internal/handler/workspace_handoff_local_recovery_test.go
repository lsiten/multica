//go:build linux || darwin

package handler

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"testing"

	"github.com/multica-ai/multica/server/internal/testutil"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/stretchr/testify/require"
)

func TestWorkspaceHandoffHTTPLocalExpiredClaimSettlesFromOriginalReceipt(t *testing.T) {
	f := newWorkspaceHandoffLocalFixture(t, true)
	metadata, err := json.Marshal(map[string][]string{"capabilities": {protocol.DaemonCapabilityWorkspaceLocalHandoffV1}})
	require.NoError(t, err)
	targetRuntime := dbfx.Runtime(t, "separate local handoff provider", testutil.Cols{
		"daemon_id": f.source.host, "runtime_mode": "local", "provider": "codex", "metadata": string(metadata),
		"last_seen_at": testutil.Raw("now() - interval '1 minute'"),
	})
	dbfx.Exec(t, "UPDATE agent_runtime SET last_seen_at = now() WHERE id = $1", f.source.runtime)
	agent := dbfx.Agent(t, "local destination task agent", targetRuntime)
	destinationTask := dbfx.Task(t, agent, testutil.Cols{
		"runtime_id": targetRuntime, "work_dir": f.destination.path, "status": "completed",
	})
	f.input.Destination.workspaceHandoffEndpoint = workspaceHandoffEndpoint{RuntimeID: targetRuntime, TaskID: destinationTask}
	payload := []byte("local payload")
	require.NoError(t, os.WriteFile(filepath.Join(f.source.path, "source.bin"), payload, 0o600))

	post := f.async(http.MethodPost, "", f.input)
	command := f.claim(f.source, protocol.WorkspaceLocalHandoffCopy)
	require.Equal(t, targetRuntime, command.WorkspaceLocalHandoff.Destination.RuntimeID)
	require.Equal(t, destinationTask, command.WorkspaceLocalHandoff.Destination.TaskID)
	require.Empty(t, command.WorkspaceLocalHandoff.Destination.ProjectResourceID)

	dbfx.Exec(t, "UPDATE workspace_handoff SET expires_at = now() - interval '1 second' WHERE workspace_id=$1 AND id=$2",
		testWorkspaceID, f.input.ID)
	restartedHandler := workspaceHandoffTestHandler()
	restarted := &workspaceHandoffHTTPFixture{
		t: t, ctx: f.ctx, token: f.token, input: f.input, source: f.source, destination: f.destination,
		handler: restartedHandler, http: workspaceHandoffTestRouter(restartedHandler),
	}
	response := restarted.expect(restarted.call(http.MethodGet, f.idPath(), nil), http.StatusOK, workspaceHandoffUnknown)
	require.Contains(t, response, workspaceHandoffLocalUnknownCode)
	require.Nil(t, restarted.handler.localReviewRelay.claim(testWorkspaceID, targetRuntime).Command)

	copied, err := copyFixtureWorkspaceHandoff(f, command)
	require.NoError(t, err)
	digest := sha256.Sum256(payload)
	require.Equal(t, digest, copied.SHA256)
	f.report(f.source, command, protocol.LocalReviewResult{WorkspaceLocalHandoff: &protocol.WorkspaceLocalHandoffResult{
		Bytes: copied.Bytes, SHA256: hex.EncodeToString(copied.SHA256[:]),
	}})
	confirmed := f.expect(<-post, http.StatusOK, workspaceHandoffCopied)
	require.NotContains(t, confirmed, workspaceHandoffLocalUnknownCode)
	var published workspaceHandoffResponse
	require.NoError(t, json.Unmarshal([]byte(confirmed), &published))
	require.Equal(t, &protocol.WorkspaceLocalHandoffResult{
		Bytes: int64(len(payload)), SHA256: hex.EncodeToString(digest[:]),
	}, published.Result)
	require.JSONEq(t, confirmed, restarted.expect(restarted.call(http.MethodGet, f.idPath(), nil), http.StatusOK, workspaceHandoffCopied))
	require.JSONEq(t, confirmed, restarted.expect(restarted.call(http.MethodPost, "", f.input), http.StatusOK, workspaceHandoffCopied))
	for _, path := range []string{filepath.Join(f.source.path, "source.bin"), filepath.Join(f.destination.path, f.input.Destination.RelativePath)} {
		body, err := os.ReadFile(path)
		require.NoError(t, err)
		require.Equal(t, payload, body)
	}
	requireNoWorkspaceHandoffLocalCommands(restarted)
	require.Nil(t, restarted.handler.localReviewRelay.claim(testWorkspaceID, targetRuntime).Command)
	t.Log("the original authenticated receipt confirmed an expired local copy without reissuing the operation")
}
