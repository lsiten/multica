package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestWorkspaceHandoffStatusReadCancelsAfterLastWaiter(t *testing.T) {
	var reads workspaceHandoffStatusReads
	key := workspaceHandoffStatusKey{session: "destination"}
	first, cancelFirst := context.WithCancel(t.Context())
	defer cancelFirst()
	second, cancelSecond := context.WithCancel(t.Context())
	defer cancelSecond()
	started := make(chan context.Context, 1)
	finished := make(chan struct{}, 1)
	probe := func(ctx context.Context) workspaceHandoffStatusResult {
		started <- ctx
		<-ctx.Done()
		finished <- struct{}{}
		return workspaceHandoffStatusResult{err: ctx.Err()}
	}
	result1, result2 := make(chan workspaceHandoffStatusResult, 1), make(chan workspaceHandoffStatusResult, 1)
	go func() { result1 <- reads.read(first, key, probe) }()
	var shared context.Context
	select {
	case shared = <-started:
	case <-time.After(time.Second):
		t.Fatal("initial probe did not start")
	}
	go func() { result2 <- reads.read(second, key, probe) }()
	require.Eventually(t, func() bool {
		reads.mu.Lock()
		defer reads.mu.Unlock()
		return reads.flights[key] != nil && reads.flights[key].waiters == 2
	}, time.Second, time.Millisecond)

	cancelFirst()
	require.ErrorIs(t, (<-result1).err, context.Canceled)
	require.NoError(t, shared.Err(), "the second caller still needs the destination receipt")

	cancelSecond()
	require.ErrorIs(t, (<-result2).err, context.Canceled)
	select {
	case <-finished:
	case <-time.After(time.Second):
		t.Fatal("destination probe survived the last waiter")
	}
	reads.mu.Lock()
	defer reads.mu.Unlock()
	require.Empty(t, reads.flights)
}

func TestWorkspaceHandoffHTTPReusesProgressAcrossStaggeredReaders(t *testing.T) {
	f := newWorkspaceHandoffHTTPFixture(t)
	f.startSimulatedPeers()
	first := f.async(http.MethodGet, f.idPath(), nil)
	command := f.claim(f.destination, protocol.WorkspaceTransferReceiveStatus)
	receipt := workspaceHandoffTestReceipt(protocol.WorkspaceTransferReceiving)
	receipt.WorkspaceTransferReceive.Progress = &protocol.WorkspaceTransferProgress{ReceivedBytes: 50, TotalBytes: 100}
	f.report(f.destination, command, receipt)
	preview := f.expect(<-first, http.StatusAccepted, workspaceHandoffReceiving)
	var progress workspaceHandoffResponse
	require.NoError(t, json.Unmarshal([]byte(preview), &progress))
	require.Equal(t, receipt.WorkspaceTransferReceive.Progress, progress.Progress)

	ctx, cancel := context.WithTimeout(f.ctx, 250*time.Millisecond)
	defer cancel()
	request := f.request(http.MethodGet, f.idPath(), nil).WithContext(ctx)
	next := httptest.NewRecorder()
	f.http.ServeHTTP(next, request)
	require.JSONEq(t, preview, f.expect(next, http.StatusAccepted, workspaceHandoffReceiving))
	f.requireNoPendingHandoffProbe(f.destination)

	timer := time.NewTimer(handoffProgressReuseWindow)
	defer timer.Stop()
	select {
	case <-timer.C:
	case <-f.ctx.Done():
		t.Fatal(f.ctx.Err())
	}
	final := f.async(http.MethodGet, f.idPath(), nil)
	command = f.claim(f.destination, protocol.WorkspaceTransferReceiveStatus)
	f.report(f.destination, command, workspaceHandoffTestReceipt(protocol.WorkspaceTransferReceivePublished))
	f.expect(<-final, http.StatusOK, workspaceHandoffCopied)
	f.expect(f.call(http.MethodGet, f.idPath(), nil), http.StatusOK, workspaceHandoffCopied)
	f.requireNoPendingHandoffProbe(f.destination)
}

func TestWorkspaceGitHandoffHTTPCancelBypassesSharedProgress(t *testing.T) {
	f := newWorkspaceGitHandoffHTTPFixture(t)
	f.http = workspaceGitHandoffTestRouter(f.handler)
	_, session := f.startGitFixturePeers()
	first := f.asyncGit(http.MethodGet, f.gitPath(), nil)
	command := f.claim(f.destination, protocol.WorkspaceGitHandoffTargetStatus)
	receipt := gitHandoffFixtureReceipt(protocol.WorkspaceGitHandoffReceiving, session)
	receipt.Progress = &protocol.WorkspaceTransferProgress{ReceivedBytes: 50, TotalBytes: 100}
	f.report(f.destination, command, protocol.LocalReviewResult{WorkspaceGitHandoff: receipt})
	require.Equal(t, receipt.Progress, f.expectGit(<-first, http.StatusAccepted, workspaceHandoffReceiving).Progress)

	cancel := f.asyncGit(http.MethodDelete, f.gitPath(), nil)
	command = f.claim(f.destination, protocol.WorkspaceGitHandoffTargetCancel)
	f.report(f.destination, command, protocol.LocalReviewResult{
		WorkspaceGitHandoff: gitHandoffFixtureReceipt(protocol.WorkspaceGitHandoffCanceled, session),
	})
	command = f.claim(f.source, protocol.WorkspaceGitHandoffSourceCancel)
	f.report(f.source, command, protocol.LocalReviewResult{})
	require.Nil(t, f.expectGit(<-cancel, http.StatusOK, workspaceHandoffCanceled).Progress)
	require.Nil(t, f.expectGit(f.callGit(http.MethodGet, f.gitPath(), nil), http.StatusOK, workspaceHandoffCanceled).Progress)
	f.requireNoPendingHandoffProbe(f.destination)
}

func TestWorkspaceHandoffHTTPPersistsPublicationAfterStatusDisconnect(t *testing.T) {
	t.Run("file", func(t *testing.T) {
		f := newWorkspaceHandoffHTTPFixture(t)
		f.startSimulatedPeers()
		f.disconnectDuringPublication(workspaceHandoffTestPath+f.idPath(), f.input.ID, func() {
			command := f.claim(f.destination, protocol.WorkspaceTransferReceiveStatus)
			f.report(f.destination, command, workspaceHandoffTestReceipt(protocol.WorkspaceTransferReceivePublished))
		})
		f.expect(f.call(http.MethodGet, f.idPath(), nil), http.StatusOK, workspaceHandoffCopied)
		f.requireNoPendingHandoffProbe(f.destination)
	})

	t.Run("git", func(t *testing.T) {
		f := newWorkspaceGitHandoffHTTPFixture(t)
		f.http = workspaceGitHandoffTestRouter(f.handler)
		_, targetSession := f.startGitFixturePeers()
		ref := "refs/multica/handoffs/" + f.gitInput.ID
		f.disconnectDuringPublication(workspaceGitHandoffTestPath+f.gitPath(), f.gitInput.ID, func() {
			command := f.claim(f.destination, protocol.WorkspaceGitHandoffTargetStatus)
			receipt := gitHandoffFixtureReceipt(protocol.WorkspaceGitHandoffPublished, targetSession)
			receipt.IsolatedRef = ref
			f.report(f.destination, command, protocol.LocalReviewResult{WorkspaceGitHandoff: receipt})
		})
		result := f.expectGit(f.callGit(http.MethodGet, f.gitPath(), nil), http.StatusOK, workspaceHandoffCopied)
		require.Equal(t, ref, result.IsolatedRef)
		f.requireNoPendingHandoffProbe(f.destination)
	})
}

func (f *workspaceHandoffHTTPFixture) disconnectDuringPublication(path, id string, report func()) {
	t := f.t
	t.Helper()
	tx, err := testPool.Begin(f.ctx)
	require.NoError(t, err)
	defer tx.Rollback(t.Context())
	_, err = tx.Exec(f.ctx, `SELECT id FROM workspace_handoff WHERE workspace_id=$1 AND actor_id=$2 AND id=$3 FOR UPDATE`, testWorkspaceID, testUserID, id)
	require.NoError(t, err)
	pid := holderBackendPID(t, f.ctx, tx)

	ctx, cancel := context.WithCancel(f.ctx)
	defer cancel()
	request := newRequestAsUser("", http.MethodGet, path, nil).WithContext(ctx)
	request.Header.Set("Authorization", "Bearer "+f.token)
	disconnected := make(chan struct{})
	go func() {
		defer close(disconnected)
		f.http.ServeHTTP(httptest.NewRecorder(), request)
	}()
	report()
	require.True(t, waitForWaiterBlockedBy(t, pid, 500*time.Millisecond), "validated publication did not reach its DB write")
	cancel()
	select {
	case <-disconnected:
	case <-time.After(500 * time.Millisecond):
		t.Fatal("status request did not return while the database row was still locked")
	}
	// Give the canceled request a chance to unwind while the receipt still cannot commit.
	require.Never(t, func() bool {
		return !waitForWaiterBlockedBy(t, pid, 0)
	}, 80*time.Millisecond, 20*time.Millisecond, "disconnect aborted the admitted publication write")
	require.NoError(t, tx.Commit(f.ctx))
	key := db.GetWorkspaceHandoffParams{WorkspaceID: parseUUID(testWorkspaceID), ActorID: parseUUID(testUserID), ID: parseUUID(id)}
	require.EventuallyWithT(t, func(collect *assert.CollectT) {
		row, err := f.handler.Queries.GetWorkspaceHandoff(f.ctx, key)
		require.NoError(collect, err)
		require.Equal(collect, workspaceHandoffCopied, row.State)
	}, time.Second, 20*time.Millisecond)
}
