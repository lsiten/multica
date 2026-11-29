package handler

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/multica-ai/multica/server/internal/daemon/localreview"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/stretchr/testify/require"
)

func (f *workspaceGitHandoffHTTPFixture) postFixtureOffer() (<-chan *httptest.ResponseRecorder, string) {
	f.t.Helper()
	start := f.asyncGit(http.MethodPost, "", f.gitInput)
	command := f.claim(f.source, protocol.WorkspaceGitHandoffSourceOffer)
	size := int64(512)
	offer := gitHandoffFixtureReceipt(protocol.WorkspaceGitHandoffOffered, uuid.NewString())
	offer.SDP, offer.Size, offer.SHA256 = gitHandoffFixtureSDP("offer", "v=0\r\n"), &size, strings.Repeat("f", 64)
	f.report(f.source, command, protocol.LocalReviewResult{WorkspaceGitHandoff: offer})
	return start, offer.SessionID
}

func (f *workspaceGitHandoffHTTPFixture) postFixtureAnswer() string {
	f.t.Helper()
	command := f.claim(f.destination, protocol.WorkspaceGitHandoffTargetOffer)
	answer := gitHandoffFixtureReceipt(protocol.WorkspaceGitHandoffReceiving, uuid.NewString())
	answer.SDP = gitHandoffFixtureSDP("answer", "v=0\r\n")
	f.report(f.destination, command, protocol.LocalReviewResult{WorkspaceGitHandoff: answer})
	return answer.SessionID
}

func (f *workspaceGitHandoffHTTPFixture) startGitFixturePeers() (string, string) {
	f.t.Helper()
	start, source := f.postFixtureOffer()
	target := f.postFixtureAnswer()
	command := f.claim(f.source, protocol.WorkspaceGitHandoffSourceAnswer)
	f.report(f.source, command, protocol.LocalReviewResult{WorkspaceGitHandoff: gitHandoffFixtureReceipt(protocol.WorkspaceGitHandoffSending, source)})
	f.expectGit(<-start, http.StatusAccepted, workspaceHandoffReceiving)
	return source, target
}

func TestWorkspaceGitHandoffHTTPRejectsWrongRepositoryOldRuntimeAndUnsafeSelection(t *testing.T) {
	for _, scenario := range []struct {
		name      string
		status    int
		configure func(*workspaceGitHandoffHTTPFixture)
	}{
		{"unrelated repository project", http.StatusNotFound, func(f *workspaceGitHandoffHTTPFixture) {
			f.gitInput.Destination.RepositoryResourceID = f.gitInput.Source.RepositoryResourceID
		}},
		{"different registered remote", http.StatusConflict, func(f *workspaceGitHandoffHTTPFixture) {
			f.replaceGitRemote("https://git.example.test/Team/different.git")
		}},
		{"different registered port", http.StatusConflict, func(f *workspaceGitHandoffHTTPFixture) {
			f.replaceGitRemote("https://git.example.test:8443/Team/repo.git")
		}},
		{"older runtime", http.StatusNotImplemented, func(f *workspaceGitHandoffHTTPFixture) {
			_, err := testPool.Exec(f.ctx, "UPDATE agent_runtime SET metadata='{}' WHERE id=$1", f.destination.runtime)
			require.NoError(f.t, err)
		}},
		{"offline runtime", http.StatusConflict, func(f *workspaceGitHandoffHTTPFixture) {
			dbfx.Exec(f.t, "UPDATE agent_runtime SET status='offline' WHERE id=$1", f.destination.runtime)
		}},
		{"revision is an option", http.StatusBadRequest, func(f *workspaceGitHandoffHTTPFixture) { f.gitInput.HeadOID = "--all" }},
		{"path escapes checkout", http.StatusBadRequest, func(f *workspaceGitHandoffHTTPFixture) {
			f.gitInput.Destination.Path = f.destination.path + "/../other"
		}},
		{"same runtime", http.StatusConflict, func(f *workspaceGitHandoffHTTPFixture) { f.gitInput.Destination.RuntimeID = f.source.runtime }},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			f := newWorkspaceGitHandoffHTTPFixture(t)
			scenario.configure(f)
			response := f.callGit(http.MethodPost, "", f.gitInput)
			require.Equal(t, scenario.status, response.Code, response.Body.String())
			_, err := f.handler.Queries.GetWorkspaceHandoff(f.ctx, db.GetWorkspaceHandoffParams{
				WorkspaceID: parseUUID(testWorkspaceID), ActorID: parseUUID(testUserID), ID: parseUUID(f.gitInput.ID),
			})
			require.ErrorIs(t, err, pgx.ErrNoRows)
			require.Nil(t, f.handler.localReviewRelay.claim(testWorkspaceID, f.source.runtime).Command)
			require.Nil(t, f.handler.localReviewRelay.claim(testWorkspaceID, f.destination.runtime).Command)
		})
	}
}

func (f *workspaceGitHandoffHTTPFixture) replaceGitRemote(remote string) {
	f.t.Helper()
	raw, err := json.Marshal(githubRepoRef{URL: remote})
	require.NoError(f.t, err)
	_, err = testPool.Exec(f.ctx, "UPDATE project_resource SET resource_ref=$2 WHERE id=$1", f.targetRepository, raw)
	require.NoError(f.t, err)
}

func TestWorkspaceGitHandoffHTTPWrongBasePersistsFailureWithoutContactingTarget(t *testing.T) {
	f := newWorkspaceGitHandoffHTTPFixture(t)
	f.setupCheckouts(nil)
	f.gitInput.BaseOID = strings.Repeat("a", 40)
	start := f.asyncGit(http.MethodPost, "", f.gitInput)
	command := f.claim(f.source, protocol.WorkspaceGitHandoffSourceOffer)
	_, err := localreview.ExportGitHandoff(f.ctx, f.localHandoff(command), t.TempDir())
	require.ErrorIs(t, err, localreview.ErrGitHandoffBase)
	f.report(f.source, command, protocol.LocalReviewResult{Error: err.Error()})
	receipt := f.expectGit(<-start, http.StatusOK, workspaceHandoffFailed)
	require.Equal(t, workspaceGitHandoffSetupCode, receipt.Error)
	require.Nil(t, f.handler.localReviewRelay.claim(testWorkspaceID, f.destination.runtime).Command)
	f.expectGit(f.callGit(http.MethodPost, "", f.gitInput), http.StatusOK, workspaceHandoffFailed)
}

func TestWorkspaceGitHandoffHTTPCancelAndLostReceiptDoNotInventPublication(t *testing.T) {
	for _, scenario := range []string{"canceled", "wrong isolated ref", "wrong target session", "lost target receipt"} {
		t.Run(scenario, func(t *testing.T) {
			f := newWorkspaceGitHandoffHTTPFixture(t)
			sourceSession, targetSession := f.startGitFixturePeers()
			method, action := http.MethodGet, protocol.WorkspaceGitHandoffTargetStatus
			if scenario == "canceled" {
				method, action = http.MethodDelete, protocol.WorkspaceGitHandoffTargetCancel
			}
			done := f.asyncGit(method, f.gitPath(), nil)
			command := f.claim(f.destination, action)
			require.Equal(t, targetSession, command.WorkspaceGitHandoff.SessionID)
			var receipt protocol.LocalReviewResult
			state := workspaceHandoffUnknown
			switch scenario {
			case "canceled":
				state = workspaceHandoffCanceled
				receipt.WorkspaceGitHandoff = gitHandoffFixtureReceipt(protocol.WorkspaceGitHandoffCanceled, targetSession)
			case "wrong isolated ref":
				receipt.WorkspaceGitHandoff = gitHandoffFixtureReceipt(protocol.WorkspaceGitHandoffPublished, targetSession)
				receipt.WorkspaceGitHandoff.IsolatedRef = "refs/multica/handoffs/" + uuid.NewString()
			case "wrong target session":
				receipt.WorkspaceGitHandoff = gitHandoffFixtureReceipt(protocol.WorkspaceGitHandoffPublished, uuid.NewString())
				receipt.WorkspaceGitHandoff.IsolatedRef = "refs/multica/handoffs/" + f.gitInput.ID
			case "lost target receipt":
				receipt.Error = "Git handoff session unavailable"
			}
			f.report(f.destination, command, receipt)
			if scenario == "canceled" {
				cancel := f.claim(f.source, protocol.WorkspaceGitHandoffSourceCancel)
				require.Equal(t, sourceSession, cancel.WorkspaceGitHandoff.SessionID)
				f.report(f.source, cancel, protocol.LocalReviewResult{WorkspaceGitHandoff: gitHandoffFixtureReceipt(protocol.WorkspaceGitHandoffCanceled, sourceSession)})
			}
			result := f.expectGit(<-done, http.StatusOK, state)
			if state == workspaceHandoffUnknown {
				require.Equal(t, workspaceGitHandoffUnknownCode, result.Error)
			}
			f.expectGit(f.callGit(http.MethodPost, "", f.gitInput), http.StatusOK, state)
		})
	}
}

func TestWorkspaceGitHandoffHTTPRevocationBeforeAnswerFencesSourceAndTarget(t *testing.T) {
	f := newWorkspaceGitHandoffHTTPFixture(t)
	start, sourceSession := f.postFixtureOffer()
	command := f.claim(f.destination, protocol.WorkspaceGitHandoffTargetOffer)
	f.replaceGitRemote("https://git.example.test/Team/replaced.git")
	answer := gitHandoffFixtureReceipt(protocol.WorkspaceGitHandoffReceiving, uuid.NewString())
	answer.SDP = gitHandoffFixtureSDP("answer", "v=0\r\n")

	f.report(f.destination, command, protocol.LocalReviewResult{WorkspaceGitHandoff: answer})
	for _, endpoint := range []struct {
		side            workspaceHandoffTestSide
		action, session string
	}{{f.source, protocol.WorkspaceGitHandoffSourceCancel, sourceSession}, {f.destination, protocol.WorkspaceGitHandoffTargetCancel, answer.SessionID}} {
		cancel := f.claim(endpoint.side, endpoint.action)
		require.Equal(t, endpoint.session, cancel.WorkspaceGitHandoff.SessionID)
		f.report(endpoint.side, cancel, protocol.LocalReviewResult{WorkspaceGitHandoff: gitHandoffFixtureReceipt(protocol.WorkspaceGitHandoffCanceled, endpoint.session)})
	}
	f.expectGit(<-start, http.StatusOK, workspaceHandoffFailed)
	require.Equal(t, http.StatusNotFound, f.callGit(http.MethodGet, f.gitPath(), nil).Code)
	require.Equal(t, http.StatusNotFound, f.callGit(http.MethodDelete, f.gitPath(), nil).Code)
	require.Nil(t, f.handler.localReviewRelay.claim(testWorkspaceID, f.source.runtime).Command)
	require.Nil(t, f.handler.localReviewRelay.claim(testWorkspaceID, f.destination.runtime).Command)
}

func TestWorkspaceGitHandoffHTTPCancelWhileStartingNeverReleasesAnswer(t *testing.T) {
	f := newWorkspaceGitHandoffHTTPFixture(t)
	start, sourceSession := f.postFixtureOffer()
	command := f.claim(f.destination, protocol.WorkspaceGitHandoffTargetOffer)
	f.expectGit(f.callGit(http.MethodDelete, f.gitPath(), nil), http.StatusOK, workspaceHandoffCanceled)
	answer := gitHandoffFixtureReceipt(protocol.WorkspaceGitHandoffReceiving, uuid.NewString())
	answer.SDP = gitHandoffFixtureSDP("answer", "v=0\r\n")
	f.report(f.destination, command, protocol.LocalReviewResult{WorkspaceGitHandoff: answer})
	sourceCancel := f.claim(f.source, protocol.WorkspaceGitHandoffSourceCancel)
	targetCancel := f.claim(f.destination, protocol.WorkspaceGitHandoffTargetCancel)
	require.Equal(t, sourceSession, sourceCancel.WorkspaceGitHandoff.SessionID)
	require.Equal(t, answer.SessionID, targetCancel.WorkspaceGitHandoff.SessionID)
	f.report(f.source, sourceCancel, protocol.LocalReviewResult{WorkspaceGitHandoff: gitHandoffFixtureReceipt(protocol.WorkspaceGitHandoffCanceled, sourceSession)})
	f.report(f.destination, targetCancel, protocol.LocalReviewResult{WorkspaceGitHandoff: gitHandoffFixtureReceipt(protocol.WorkspaceGitHandoffCanceled, answer.SessionID)})
	f.expectGit(<-start, http.StatusOK, workspaceHandoffCanceled)
	require.Empty(t, f.row().DestinationSession)
}
