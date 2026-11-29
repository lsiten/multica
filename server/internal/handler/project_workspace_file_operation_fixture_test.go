//go:build linux || darwin

package handler

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/multica-ai/multica/server/internal/daemon/workspacefiles"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/stretchr/testify/require"
)

type projectWorkspaceFileReceipt struct {
	protocol.WorkspaceFileOperationResult
	FileID string `json:"file_id"`
}

func (f *projectWorkspaceFileHTTPFixture) operation(id string, operation protocol.WorkspaceFileOperation) protocol.LocalReviewCommand {
	request := f.command
	request.Action, request.CommandID, request.FileOperation = "file_operation", id, &operation
	return request
}

func (f *projectWorkspaceFileHTTPFixture) request(command protocol.LocalReviewCommand) *http.Request {
	request := newRequestAsUser("", http.MethodPost, projectWorkspaceFileTestPath, command).WithContext(f.relay.ctx)
	request.Header.Set("Authorization", "Bearer "+f.relay.token)
	return request
}

func (f *projectWorkspaceFileHTTPFixture) call(command protocol.LocalReviewCommand) *httptest.ResponseRecorder {
	response := httptest.NewRecorder()
	f.relay.http.ServeHTTP(response, f.request(command))
	return response
}

func (f *projectWorkspaceFileHTTPFixture) async(command protocol.LocalReviewCommand) <-chan *httptest.ResponseRecorder {
	response := make(chan *httptest.ResponseRecorder, 1)
	go func() { response <- f.call(command) }()
	return response
}

func (f *projectWorkspaceFileHTTPFixture) reportPage(command protocol.LocalReviewCommand, page []byte) {
	f.relay.report(f.relay.source, command, protocol.LocalReviewResult{Page: page})
}

func (f *projectWorkspaceFileHTTPFixture) requireIdle() {
	f.relay.t.Helper()
	require.Nil(f.relay.t, f.relay.handler.localReviewRelay.claim(testWorkspaceID, f.relay.source.runtime).Command)
	if f.relay.replica != nil {
		f.relay.requireNoPendingHandoffProbe(f.relay.source)
	}
}

func projectWorkspaceFileListing(t *testing.T, path string, entries ...string) []byte {
	t.Helper()
	type entry struct {
		Path      string `json:"path"`
		Directory bool   `json:"directory"`
	}
	listing := make([]entry, 0, len(entries))
	for _, name := range entries {
		listing = append(listing, entry{Path: name})
	}
	data, err := json.Marshal(struct {
		Path      string  `json:"path"`
		Entries   []entry `json:"entries"`
		Supported bool    `json:"file_operations_supported"`
		Identity  bool    `json:"file_operation_identity_supported"`
		Edit      bool    `json:"file_edit_identity_supported"`
	}{path, listing, true, true, true})
	require.NoError(t, err)
	return data
}

func projectWorkspaceFileResponse(t *testing.T, response *httptest.ResponseRecorder) json.RawMessage {
	t.Helper()
	require.Equal(t, http.StatusOK, response.Code, response.Body.String())
	var result protocol.LocalReviewResult
	require.NoError(t, json.Unmarshal(response.Body.Bytes(), &result))
	require.Empty(t, result.Error)
	return result.Page
}

func (f *projectWorkspaceFileHTTPFixture) apply(id string, operation protocol.WorkspaceFileOperation) projectWorkspaceFileReceipt {
	t := f.relay.t
	t.Helper()
	response := f.async(f.operation(id, operation))
	command := f.relay.claim(f.relay.source, "file_operation")
	require.Equal(t, id, command.CommandID)
	require.NotEmpty(t, command.FileOperationID)
	require.Equal(t, operation, *command.FileOperation)
	replay := f.call(f.operation(id, operation))
	require.Equal(t, http.StatusConflict, replay.Code)
	require.Contains(t, replay.Body.String(), "workspace_file_operation_unknown")
	f.requireIdle()
	receipt, err := workspacefiles.Apply(f.relay.ctx, f.files, workspacefiles.Request{
		CommandID: command.CommandID, OperationID: command.FileOperationID, ActorID: command.ActorID, Operation: operation,
	})
	require.NoError(t, err)
	page, err := json.Marshal(receipt)
	require.NoError(t, err)
	f.reportPage(command, page)
	var admitted projectWorkspaceFileReceipt
	require.NoError(t, json.Unmarshal(projectWorkspaceFileResponse(t, <-response), &admitted))
	require.Equal(t, receipt, admitted.WorkspaceFileOperationResult)
	return admitted
}
