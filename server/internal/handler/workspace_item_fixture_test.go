//go:build linux || darwin

package handler

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"

	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/stretchr/testify/require"
)

func (f *workspaceItemHTTPFixture) request(input workspaceItemRequest) *http.Request {
	r := newRequestAsUser("", http.MethodPost, workspaceItemTestPath, input).WithContext(f.project.relay.ctx)
	r.Header.Set("Authorization", "Bearer "+f.project.relay.token)
	return r
}

func (f *workspaceItemHTTPFixture) call(input workspaceItemRequest) *httptest.ResponseRecorder {
	response := httptest.NewRecorder()
	f.project.relay.http.ServeHTTP(response, f.request(input))
	return response
}

func (f *workspaceItemHTTPFixture) async(input workspaceItemRequest) <-chan *httptest.ResponseRecorder {
	ready := make(chan *httptest.ResponseRecorder, 1)
	go func() { ready <- f.call(input) }()
	return ready
}

func (f *workspaceItemHTTPFixture) finishStat(input workspaceItemRequest, side workspaceHandoffTestSide) *httptest.ResponseRecorder {
	t := f.project.relay.t
	t.Helper()
	post := f.async(input)
	command := f.project.relay.claim(side, protocol.WorkspaceItemAction)
	require.Equal(t, input.RelativePath, command.RelativePath)
	require.Nil(t, command.WorkspaceTransfer)
	require.Nil(t, command.WorkspaceTransferReceive)
	info, err := f.project.files.Working.Lstat(command.RelativePath)
	var result protocol.LocalReviewResult
	if err != nil {
		result.Error = "workspace item is unavailable"
	} else {
		result.WorkspaceItem = &protocol.WorkspaceItemMetadata{Path: command.RelativePath, Directory: new(info.IsDir())}
		if !info.IsDir() {
			result.WorkspaceItem.Size = new(info.Size())
			result.WorkspaceItem.ContentRevision = strings.Repeat("a", 64)
		}
	}
	f.project.relay.report(side, command, result)
	return <-post
}

func (f *workspaceItemHTTPFixture) observe(input workspaceItemRequest) protocol.WorkspaceItem {
	t := f.project.relay.t
	t.Helper()
	response := f.finishStat(input, f.project.relay.source)
	require.Equal(t, http.StatusOK, response.Code, response.Body.String())
	require.Equal(t, "no-store", response.Header().Get("Cache-Control"))
	require.Less(t, response.Body.Len(), 512)
	require.NotContains(t, response.Body.String(), "private sample bytes")
	require.NotContains(t, response.Body.String(), f.project.command.Path)
	var item protocol.WorkspaceItem
	require.NoError(t, json.Unmarshal(response.Body.Bytes(), &item))
	require.Equal(t, input.RelativePath, item.Path)
	return item
}
