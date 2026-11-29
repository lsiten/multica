//go:build linux || darwin

package handler

import (
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/multica-ai/multica/server/internal/daemon/workspacefiles"
	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/stretchr/testify/require"
)

func TestWorkspaceHandoffHTTPLocalPersistsFileAndDirectoryReceipts(t *testing.T) {
	for _, directory := range []bool{false, true} {
		name := "file"
		if directory {
			name = "directory"
		}
		t.Run(name, func(t *testing.T) {
			f := newWorkspaceHandoffLocalFixture(t, true)
			entries := map[string][]byte{"": {0, 1, 255}}
			if directory {
				entries = map[string][]byte{"first": []byte("first"), "nested/second": []byte("second")}
				dbfx.Exec(t, "UPDATE workspace_file_resource SET directory = true WHERE id = $1", f.input.Source.FileID)
				metadata, err := json.Marshal(map[string][]string{"capabilities": {protocol.DaemonCapabilityWorkspaceLocalHandoffV1}})
				require.NoError(t, err)
				f.destination.runtime = dbfx.Runtime(t, "older destination on registered daemon", testutil.Cols{
					"daemon_id": f.source.host, "runtime_mode": "local", "provider": "codex", "metadata": string(metadata),
					"last_seen_at": testutil.Raw("now() - interval '1 minute'"),
				})
				f.input.Destination.RuntimeID = f.destination.runtime
				f.source.runtime = dbfx.Runtime(t, "older sender on registered daemon", testutil.Cols{
					"daemon_id": f.source.host, "runtime_mode": "local", "provider": "pi", "metadata": string(metadata),
					"last_seen_at": testutil.Raw("now() - interval '2 minutes'"),
				})
				f.input.Source.RuntimeID = f.source.runtime
			}
			for path, payload := range entries {
				name := filepath.Join(f.source.path, "source.bin", path)
				require.NoError(t, os.MkdirAll(filepath.Dir(name), 0o700))
				require.NoError(t, os.WriteFile(name, payload, 0o600))
			}
			if directory {
				require.NoError(t, os.Mkdir(filepath.Join(f.source.path, "source.bin", "empty"), 0o700))
			}
			post := f.async(http.MethodPost, "", f.input)
			command := f.claim(f.source, protocol.WorkspaceLocalHandoffCopy)
			f.expect(f.call(http.MethodPost, "", f.input), http.StatusAccepted, workspaceHandoffStarting)
			f.expect(f.call(http.MethodDelete, f.idPath(), nil), http.StatusAccepted, workspaceHandoffStarting)
			require.Equal(t, f.input.ID, command.CommandID)
			require.Equal(t, f.input.Source.FileID, command.FileID)
			require.Equal(t, "source.bin", command.RelativePath)
			require.Nil(t, command.WorkspaceTransfer)
			require.Nil(t, command.WorkspaceTransferReceive)
			local := command.WorkspaceLocalHandoff
			require.NotNil(t, local)
			require.NotNil(t, local.SourceDirectory)
			require.Equal(t, directory, *local.SourceDirectory)
			require.Equal(t, protocol.WorkspaceLocalHandoffDestination{
				RuntimeID: f.destination.runtime, ProjectResourceID: f.destination.resource, Path: f.destination.path,
				DirectoryRoot: f.destination.path, RelativePath: f.input.Destination.RelativePath,
			}, local.Destination)
			copied, err := copyFixtureWorkspaceHandoff(f, command)
			require.NoError(t, err)
			receipt := &protocol.WorkspaceLocalHandoffResult{Bytes: copied.Bytes, Directory: copied.Directory}
			if !copied.Directory {
				receipt.SHA256 = hex.EncodeToString(copied.SHA256[:])
			}
			f.report(f.source, command, protocol.LocalReviewResult{WorkspaceLocalHandoff: receipt})
			wire := f.expect(<-post, http.StatusOK, workspaceHandoffCopied)
			var output workspaceHandoffResponse
			require.NoError(t, json.Unmarshal([]byte(wire), &output))
			require.Equal(t, receipt, output.Result)
			require.NotContains(t, wire, f.source.path)
			require.NotContains(t, wire, f.destination.path)
			for path, payload := range entries {
				for _, name := range []string{filepath.Join(f.source.path, "source.bin", path), filepath.Join(f.destination.path, f.input.Destination.RelativePath, path)} {
					body, err := os.ReadFile(name)
					require.NoError(t, err)
					require.Equal(t, payload, body)
				}
			}
			if directory {
				require.DirExists(t, filepath.Join(f.destination.path, f.input.Destination.RelativePath, "empty"))
			}
			requireNoWorkspaceHandoffLocalCommands(f)
			f.handler = workspaceHandoffTestHandler()
			f.http = workspaceHandoffTestRouter(f.handler)
			require.JSONEq(t, wire, f.expect(f.call(http.MethodGet, f.idPath(), nil), http.StatusOK, workspaceHandoffCopied))
			require.JSONEq(t, wire, f.expect(f.call(http.MethodPost, "", f.input), http.StatusOK, workspaceHandoffCopied))
			changed := f.input
			changed.Destination.RelativePath = "different"
			require.Equal(t, http.StatusConflict, f.call(http.MethodPost, "", changed).Code)
			requireNoWorkspaceHandoffLocalCommands(f)
			t.Logf("local HTTP %s copy settled and replayed %d bytes, with one command and no offer/answer", name, receipt.Bytes)
		})
	}
}

func TestWorkspaceHandoffHTTPLocalSettlementDoesNotRedispatch(t *testing.T) {
	for _, test := range []struct {
		name, state, code string
		result            protocol.LocalReviewResult
	}{
		{name: "late collision", state: workspaceHandoffFailed, code: "workspace_handoff_destination_exists", result: protocol.LocalReviewResult{
			Error: protocol.WorkspaceLocalHandoffDestinationConflict, FileOperationRejected: true,
		}},
		{name: "missing receipt", state: workspaceHandoffUnknown, code: workspaceHandoffLocalUnknownCode},
		{name: "wrong entry type", state: workspaceHandoffUnknown, code: workspaceHandoffLocalUnknownCode, result: protocol.LocalReviewResult{
			WorkspaceLocalHandoff: &protocol.WorkspaceLocalHandoffResult{Directory: true, Bytes: 19},
		}},
		{name: "move receipt for a copy", state: workspaceHandoffUnknown, code: workspaceHandoffLocalUnknownCode, result: protocol.LocalReviewResult{
			WorkspaceLocalHandoff: &protocol.WorkspaceLocalHandoffResult{Moved: true, Bytes: 6, SHA256: strings.Repeat("a", 64)},
		}},
		{name: "uncertain working effect", state: workspaceHandoffUnknown, code: workspaceHandoffLocalUnknownCode, result: protocol.LocalReviewResult{
			Error: "unconfirmed", EffectsUnknown: true,
		}},
	} {
		t.Run(test.name, func(t *testing.T) {
			f := newWorkspaceHandoffLocalFixture(t, true)
			source := filepath.Join(f.source.path, "source.bin")
			target := filepath.Join(f.destination.path, f.input.Destination.RelativePath)
			require.NoError(t, os.WriteFile(source, []byte("source"), 0o600))
			start := f.async(http.MethodPost, "", f.input)
			command := f.claim(f.source, protocol.WorkspaceLocalHandoffCopy)
			require.NoError(t, os.WriteFile(target, []byte("later target"), 0o600))
			if test.name == "late collision" {
				_, err := copyFixtureWorkspaceHandoff(f, command)
				require.ErrorIs(t, err, os.ErrExist)
			}
			f.report(f.source, command, test.result)
			wire := f.expect(<-start, http.StatusOK, test.state)
			require.Contains(t, wire, test.code)
			require.NotContains(t, wire, "result")
			f.expect(f.call(http.MethodGet, f.idPath(), nil), http.StatusOK, test.state)
			f.expect(f.call(http.MethodPost, "", f.input), http.StatusOK, test.state)
			for path, value := range map[string]string{source: "source", target: "later target"} {
				body, err := os.ReadFile(path)
				require.NoError(t, err)
				require.Equal(t, value, string(body))
			}
			requireNoWorkspaceHandoffLocalCommands(f)
		})
	}
}

func TestWorkspaceHandoffHTTPLocalRejectsUnsupportedDaemonBeforeAdmission(t *testing.T) {
	f := newWorkspaceHandoffLocalFixture(t, false)
	response := f.call(http.MethodPost, "", f.input)
	require.Equal(t, http.StatusConflict, response.Code, response.Body.String())
	require.Contains(t, response.Body.String(), "workspace_handoff_same_host")
	_, err := f.handler.Queries.GetWorkspaceHandoff(f.ctx, db.GetWorkspaceHandoffParams{
		WorkspaceID: parseUUID(testWorkspaceID), ActorID: parseUUID(testUserID), ID: parseUUID(f.input.ID),
	})
	require.True(t, errors.Is(err, pgx.ErrNoRows))
	requireNoWorkspaceHandoffLocalCommands(f)
}

func newWorkspaceHandoffLocalFixture(t *testing.T, supported bool) *workspaceHandoffHTTPFixture {
	t.Helper()
	f := newWorkspaceHandoffHTTPFixture(t)
	f.destination.host = f.source.host
	f.destination.runtime = f.source.runtime
	f.input.Destination.RuntimeID = f.source.runtime
	capabilities := []string{}
	if supported {
		capabilities = append(capabilities, protocol.DaemonCapabilityWorkspaceLocalHandoffV1)
	}
	metadata, err := json.Marshal(map[string][]string{"capabilities": capabilities})
	require.NoError(t, err)
	dbfx.Exec(t, "UPDATE agent_runtime SET metadata = $1 WHERE id = $2", string(metadata), f.source.runtime)
	ref, err := json.Marshal(map[string]string{"local_path": f.destination.path, "daemon_id": f.destination.host})
	require.NoError(t, err)
	dbfx.Exec(t, "UPDATE project_resource SET resource_ref = $1 WHERE id = $2", string(ref), f.destination.resource)
	return f
}

func requireNoWorkspaceHandoffLocalCommands(f *workspaceHandoffHTTPFixture) {
	f.t.Helper()
	for _, side := range []workspaceHandoffTestSide{f.source, f.destination} {
		require.Nil(f.t, f.handler.localReviewRelay.claim(testWorkspaceID, side.runtime).Command, "a replay or local status dispatched another command")
	}
}

func copyFixtureWorkspaceHandoff(f *workspaceHandoffHTTPFixture, command protocol.LocalReviewCommand) (workspacefiles.HandoffResult, error) {
	f.t.Helper()
	source, err := os.OpenRoot(command.Path)
	require.NoError(f.t, err)
	defer source.Close()
	target := command.WorkspaceLocalHandoff.Destination
	destination, err := os.OpenRoot(target.Path)
	require.NoError(f.t, err)
	defer destination.Close()
	return workspacefiles.CopyHandoff(f.ctx, workspacefiles.HandoffPath{Root: source, Path: command.RelativePath}, workspacefiles.HandoffPath{Root: destination, Path: target.RelativePath})
}
