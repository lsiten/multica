package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/stretchr/testify/require"
)

func TestWorkspaceColdMetadataAcrossRedisReplicas(t *testing.T) {
	f := newWorkspaceReviewPeerHTTPFixture(t, true)
	f.h = workspaceHandoffTestHandler()
	other := workspaceHandoffTestHandler()
	enableWorkspaceRelayAcrossRedis(t, f.h, other)
	runtime, err := f.h.Queries.GetAgentRuntime(t.Context(), parseUUID(f.runtime))
	require.NoError(t, err)
	directory := newWorkspaceFileDirectory(runtime, DocumentCommentResource{
		Kind: "workspace_file", ProjectResourceID: f.resource, RuntimeID: f.runtime, WorkDir: f.root,
	})
	dbfx.Cleanup(t, "DELETE FROM workspace_file_host_state WHERE workspace_id=$1 AND host_key=$2", testWorkspaceID, directory.hostKey)
	head := strings.Repeat("a", 40)
	listingRevision := strings.Repeat("b", 64)
	const unexpected = "must-not-forward-file-content"
	const modifiedAtMS int64 = 1700000000000
	directoryPage := func(revision string) map[string]any {
		entry := map[string]any{"path": "notes.md", "size": 11, "directory": false, "file_id": uuid.NewString(), "text": unexpected}
		page := map[string]any{
			"path": f.root, "entries": []map[string]any{entry},
			"recursive": false, "next_offset": 2, "has_more": false, "file_operations_supported": true, "body": unexpected,
		}
		if revision != "" {
			page["listing_revision"] = revision
			entry["modified_at_ms"] = modifiedAtMS
		}
		return page
	}

	for _, tc := range []struct {
		name, action, scope string
		page                any
		branches            []string
		pin                 string
		conflict            string
	}{
		{"pinned directory", "workspace_files", "directory", directoryPage(listingRevision), nil, listingRevision, ""},
		{"old daemon without a pin", "workspace_files", "directory", directoryPage(""), nil, "", ""},
		{"old daemon during pinned read", "workspace_files", "directory", directoryPage(""), nil, listingRevision, protocol.WorkspaceDirectoryListingChanged},
		{"changed runtime listing", "workspace_files", "directory", directoryPage(strings.Repeat("c", 64)), nil, listingRevision, protocol.WorkspaceDirectoryListingChanged},
		{"malformed runtime digest", "workspace_files", "directory", directoryPage(unexpected), nil, "", "invalid workspace metadata page"},
		{"git history", "git_history", "checkout", map[string]any{
			"head": head, "commits": []map[string]any{{"sha": head, "subject": "First commit", "patch": unexpected}},
			"next_offset": 1, "has_more": false,
		}, nil, "", ""},
		{"repositories", "repositories", "checkout", map[string]any{"repositories": []string{f.root}, "body": unexpected}, nil, "", ""},
		{"branches", "branches", "checkout", nil, []string{"main"}, "", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			defer cancel()
			input := map[string]any{
				"project_resource_id": f.resource, "runtime_id": f.runtime, "path": f.root,
				"scope": tc.scope, "action": tc.action, "recursive": false, "limit": 100,
			}
			if tc.action == "workspace_files" {
				input["offset"], input["snapshot_id"] = 1, tc.pin
			}
			request := withChatTestWorkspaceCtx(t, newRequest(http.MethodPost, "/execute", input).WithContext(ctx))
			response := make(chan *httptest.ResponseRecorder, 1)
			go func() {
				w := httptest.NewRecorder()
				f.h.ForwardLocalReview(w, request)
				response <- w
			}()

			command := awaitColdMetadataClaim(t, ctx, other, f)
			require.Equal(t, tc.action, command.Action)
			require.Equal(t, tc.scope, command.Scope)
			require.Equal(t, f.root, command.DirectoryRoot)

			result := protocol.LocalReviewResult{ClaimToken: command.ClaimToken, Branches: tc.branches}
			if tc.action == "workspace_files" {
				result.WorkspaceGitHandoff = &protocol.WorkspaceGitHandoffResult{IsolatedRef: unexpected}
			}
			if tc.page != nil {
				var err error
				result.Page, err = json.Marshal(tc.page)
				require.NoError(t, err)
			}
			req := testutil.WithURLParams(newDaemonTokenRequest(http.MethodPost, "/relay/result", result, testWorkspaceID, f.host),
				"runtimeId", f.runtime, "commandId", command.ID)
			testutil.Call(t, other.ReportLocalReviewRelay, req).Want(http.StatusOK)

			w := <-response
			require.NotContains(t, w.Body.String(), unexpected)
			require.NotContains(t, w.Body.String(), command.ClaimToken)
			if tc.conflict != "" {
				require.Equal(t, http.StatusConflict, w.Code, w.Body.String())
				var failure struct {
					Error string `json:"error"`
					Code  string `json:"code"`
				}
				require.NoError(t, json.Unmarshal(w.Body.Bytes(), &failure))
				require.Equal(t, tc.conflict, failure.Error)
				if tc.conflict == protocol.WorkspaceDirectoryListingChanged {
					require.Equal(t, "workspace_directory_listing_changed", failure.Code)
				}
				return
			}
			require.Equal(t, http.StatusOK, w.Code, w.Body.String())
			var output protocol.LocalReviewResult
			require.NoError(t, json.Unmarshal(w.Body.Bytes(), &output))
			switch tc.action {
			case "workspace_files":
				require.Equal(t, 1, command.Offset)
				require.Equal(t, tc.pin, command.SnapshotID)
				require.Nil(t, output.WorkspaceGitHandoff)
				var page struct {
					DirectoryID     string `json:"directory_id"`
					ListingRevision string `json:"listing_revision"`
					Entries         []struct {
						FileID       string `json:"file_id"`
						ModifiedAtMS *int64 `json:"modified_at_ms"`
					} `json:"entries"`
				}
				require.NoError(t, json.Unmarshal(output.Page, &page))
				require.Equal(t, tc.pin, page.ListingRevision)
				require.Len(t, page.Entries, 1)
				if tc.pin == "" {
					require.Nil(t, page.Entries[0].ModifiedAtMS)
				} else {
					require.NotNil(t, page.Entries[0].ModifiedAtMS)
					require.Equal(t, modifiedAtMS, *page.Entries[0].ModifiedAtMS)
				}
				fileID := page.Entries[0].FileID
				dbfx.Cleanup(t, "DELETE FROM workspace_file_resource WHERE workspace_id=$1 AND id=$2", testWorkspaceID, fileID)
				row, err := f.h.Queries.GetWorkspaceFileResource(ctx, db.GetWorkspaceFileResourceParams{
					WorkspaceID: parseUUID(testWorkspaceID), DirectoryKey: page.DirectoryID, ID: parseUUID(fileID),
				})
				require.NoError(t, err)
				require.Equal(t, "notes.md", row.RelativePath)
			case "git_history":
				require.JSONEq(t, `{"head":"`+head+`","commits":[{"sha":"`+head+`","subject":"First commit"}],"next_offset":1,"has_more":false}`, string(output.Page))
			case "repositories":
				raw, err := json.Marshal(map[string]any{"repositories": []string{f.root}})
				require.NoError(t, err)
				require.JSONEq(t, string(raw), string(output.Page))
			case "branches":
				require.Equal(t, tc.branches, output.Branches)
			}
			t.Logf("%s returned %d bytes of authorized metadata across replicas", tc.action, w.Body.Len())
		})
	}
}

func awaitColdMetadataClaim(t *testing.T, ctx context.Context, handler *Handler, f workspaceReviewPeerHTTPFixture) *protocol.LocalReviewCommand {
	t.Helper()
	ticker := time.NewTicker(10 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			t.Fatalf("metadata was never claimable on the second replica: %v", ctx.Err())
		case <-ticker.C:
			req := testutil.WithURLParams(newDaemonTokenRequest(http.MethodPost, "/relay/claim", nil, testWorkspaceID, f.host), "runtimeId", f.runtime)
			var claim protocol.LocalReviewClaim
			testutil.Call(t, handler.ClaimLocalReviewRelay, req).Want(http.StatusOK).JSON(&claim)
			if claim.Command != nil {
				return claim.Command
			}
		}
	}
}
