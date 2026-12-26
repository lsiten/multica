package handler

import (
	"context"
	"encoding/json"
	"github.com/multica-ai/multica/server/internal/auth"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/multica-ai/multica/server/internal/daemon/localreview"
	"github.com/multica-ai/multica/server/internal/middleware"
	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/stretchr/testify/require"
)

const workspaceGitHandoffTestPath = "/api/local-reviews/git-handoffs"
const workspaceGitHandoffTestRemote = "https://git.example.test/Team/repo.git"
const workspaceGitHandoffTestSSHAlias = "git@git.example.test:Team/repo.git"

type workspaceGitHandoffHTTPFixture struct {
	workspaceHandoffHTTPFixture
	gitInput          workspaceGitHandoffStart
	targetRepository  string
	clientSignalBytes atomic.Int64
}

func newWorkspaceGitHandoffHTTPFixture(t *testing.T) *workspaceGitHandoffHTTPFixture {
	t.Helper()
	h := workspaceHandoffTestHandler()
	ctx, cancel := context.WithTimeout(t.Context(), 25*time.Second)
	t.Cleanup(cancel)
	f := &workspaceGitHandoffHTTPFixture{workspaceHandoffHTTPFixture: workspaceHandoffHTTPFixture{t: t, handler: h, http: workspaceGitHandoffTestRouter(h), ctx: ctx}}
	f.source = createWorkspaceHandoffTestSide(t, "Git source", []string{protocol.DaemonCapabilityWorkspaceGitHandoffV1})
	f.destination = createWorkspaceHandoffTestSide(t, "Git destination", []string{protocol.DaemonCapabilityWorkspaceGitHandoffV1})
	sourceRepo := createRegisteredGitHandoffRepository(t, f.source.project, workspaceGitHandoffTestSSHAlias)
	f.targetRepository = createRegisteredGitHandoffRepository(t, f.destination.project, workspaceGitHandoffTestRemote)
	user, err := h.Queries.GetUser(ctx, parseUUID(testUserID))
	require.NoError(t, err)
	f.token, err = h.issueJWT(user, auth.SessionClientLoginToken)
	require.NoError(t, err)
	f.gitInput = workspaceGitHandoffStart{
		ID:                           uuid.NewString(),
		workspaceGitHandoffSelection: workspaceGitHandoffSelection{BaseOID: strings.Repeat("1", 40), HeadOID: strings.Repeat("2", 40)},
		Source:                       workspaceGitHandoffEndpoint{workspaceHandoffEndpoint: f.source.endpoint(), RepositoryResourceID: sourceRepo},
		Destination:                  workspaceGitHandoffEndpoint{workspaceHandoffEndpoint: f.destination.endpoint(), RepositoryResourceID: f.targetRepository},
	}
	dbfx.Cleanup(t, "DELETE FROM workspace_handoff WHERE workspace_id=$1 AND id=$2", testWorkspaceID, f.gitInput.ID)
	return f
}

func workspaceGitHandoffTestRouter(h *Handler) http.Handler {
	router := chi.NewRouter()
	router.Use(middleware.Auth(h.Queries, nil, nil))
	router.Use(middleware.RequireWorkspaceMember(h.Queries))
	router.Route("/api/local-reviews", func(r chi.Router) {
		r.Use(RequireHumanActor)
		h.MountWorkspaceGitHandoffRoutes(r)
		h.MountWorkspaceHandoffRoutes(r)
	})
	return router
}

func createRegisteredGitHandoffRepository(t *testing.T, project, remote string) string {
	t.Helper()
	return dbfx.Insert(t, "project_resource", testutil.Cols{"workspace_id": testWorkspaceID, "project_id": project,
		"resource_type": "github_repo", "resource_ref": string(mustMarshalGitHandoffTest(t, githubRepoRef{URL: remote})), "created_by": testUserID})
}

func mustMarshalGitHandoffTest(t *testing.T, value any) []byte {
	t.Helper()
	raw, err := json.Marshal(value)
	require.NoError(t, err)
	return raw
}

func (f *workspaceGitHandoffHTTPFixture) callGit(method, path string, body any) *httptest.ResponseRecorder {
	request := newRequestAsUser("", method, workspaceGitHandoffTestPath+path, body).WithContext(f.ctx)
	request.Header.Set("Authorization", "Bearer "+f.token)
	response := httptest.NewRecorder()
	f.http.ServeHTTP(response, request)
	f.clientSignalBytes.Add(request.ContentLength + int64(response.Body.Len()))
	return response
}

func (f *workspaceGitHandoffHTTPFixture) gitPath() string { return "/" + f.gitInput.ID }

func (f *workspaceGitHandoffHTTPFixture) asyncGit(method, path string, body any) <-chan *httptest.ResponseRecorder {
	responses := make(chan *httptest.ResponseRecorder, 1)
	go func() { responses <- f.callGit(method, path, body) }()
	return responses
}

func (f *workspaceGitHandoffHTTPFixture) expectGit(response *httptest.ResponseRecorder, code int, state string) workspaceGitHandoffResponse {
	f.t.Helper()
	require.Equal(f.t, code, response.Code, response.Body.String())
	require.Equal(f.t, "no-store", response.Header().Get("Cache-Control"))
	var receipt workspaceGitHandoffResponse
	require.NoError(f.t, json.Unmarshal(response.Body.Bytes(), &receipt))
	require.Equal(f.t, state, receipt.State)
	require.Equal(f.t, f.gitInput.ID, receipt.ID)
	if state != workspaceHandoffCopied {
		require.Empty(f.t, receipt.IsolatedRef)
	}
	return receipt
}

func (f *workspaceGitHandoffHTTPFixture) row() db.WorkspaceHandoff {
	f.t.Helper()
	row, err := f.handler.Queries.GetWorkspaceHandoff(f.ctx, db.GetWorkspaceHandoffParams{
		WorkspaceID: parseUUID(testWorkspaceID), ActorID: parseUUID(testUserID), ID: parseUUID(f.gitInput.ID),
	})
	require.NoError(f.t, err)
	return row
}

func (f *workspaceGitHandoffHTTPFixture) setupCheckouts(bundlePayload []byte) {
	f.t.Helper()
	source, target := f.source.path, f.destination.path
	gitHandoffTestRun(f.t, source, "init", "-b", "main")
	gitHandoffTestRun(f.t, source, "config", "user.name", "Handoff Fixture")
	gitHandoffTestRun(f.t, source, "config", "user.email", "handoff@example.test")
	gitHandoffTestRun(f.t, source, "remote", "add", "origin", workspaceGitHandoffTestSSHAlias)
	write := func(root, path, content string) {
		require.NoError(f.t, os.WriteFile(filepath.Join(root, path), []byte(content), 0o600))
	}
	write(source, "file.txt", "base")
	gitHandoffTestRun(f.t, source, "add", "file.txt")
	gitHandoffTestRun(f.t, source, "commit", "-m", "base")
	f.gitInput.BaseOID = gitHandoffTestRun(f.t, source, "rev-parse", "HEAD")
	gitHandoffTestRun(f.t, target, "clone", "--no-local", "--single-branch", "--branch", "main", "--", source, ".")
	gitHandoffTestRun(f.t, target, "remote", "set-url", "origin", workspaceGitHandoffTestRemote)
	write(source, "file.txt", "selected")
	if len(bundlePayload) != 0 {
		write(source, "payload.bin", string(bundlePayload))
		gitHandoffTestRun(f.t, source, "add", "payload.bin")
	}
	gitHandoffTestRun(f.t, source, "commit", "-am", "selected")
	f.gitInput.HeadOID = gitHandoffTestRun(f.t, source, "rev-parse", "HEAD")
	write(source, "file.txt", "later")
	gitHandoffTestRun(f.t, source, "commit", "-am", "later")
	write(target, "file.txt", "target staged")
	gitHandoffTestRun(f.t, target, "add", "file.txt")
	write(target, "file.txt", "target dirty")
	write(target, "untracked", "untracked")
}

func gitHandoffTestRun(t *testing.T, path string, args ...string) string {
	t.Helper()
	command := exec.Command("git", append([]string{"-C", path}, args...)...)
	output, err := command.CombinedOutput()
	require.NoError(t, err, "%s: %s", args, output)
	return strings.TrimSpace(string(output))
}

func (f *workspaceGitHandoffHTTPFixture) localHandoff(command protocol.LocalReviewCommand) localreview.GitHandoffRequest {
	f.t.Helper()
	sel := command.WorkspaceGitHandoff
	require.NotNil(f.t, sel)
	require.Equal(f.t, f.gitInput.BaseOID, sel.BaseOID)
	require.Equal(f.t, f.gitInput.HeadOID, sel.HeadOID)
	require.Equal(f.t, f.gitInput.ID, sel.TransferID)
	require.Equal(f.t, "checkout", command.Scope)
	return localreview.GitHandoffRequest{
		Repository: localreview.GitHandoffRepository{Root: command.Path, ProjectID: sel.ProjectID, RepositoryID: sel.RepositoryID,
			MatchesOrigin: func(origin string) bool { return origin == sel.RepoURL }},
		Selection: localreview.GitHandoffSelection{ID: sel.TransferID, ProjectID: sel.ProjectID, RepositoryID: sel.RepositoryID, BaseOID: sel.BaseOID, HeadOID: sel.HeadOID},
	}
}

func gitHandoffFixtureSDP(kind, value string) *protocol.MirrorSessionDescription {
	return &protocol.MirrorSessionDescription{Type: kind, SDP: value}
}

func gitHandoffFixtureReceipt(state protocol.WorkspaceGitHandoffState, session string) *protocol.WorkspaceGitHandoffResult {
	return &protocol.WorkspaceGitHandoffResult{State: state, SessionID: session, ExpiresAt: time.Now().Add(time.Minute)}
}
