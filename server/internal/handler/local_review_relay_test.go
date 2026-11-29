package handler

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/multica-ai/multica/server/internal/testutil"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/stretchr/testify/require"
)

func TestLocalReviewPeerSignalsStayWithTheirProcess(t *testing.T) {
	for _, mode := range []string{"memory", "redis"} {
		t.Run(mode, func(t *testing.T) {
			f := newWorkspaceReviewPeerHTTPFixture(t, true)
			worker := f.h
			if mode == "redis" {
				worker = &Handler{Queries: f.h.Queries, localReviewRelay: &localReviewRelay{}}
				enableWorkspaceRelayAcrossRedis(t, f.h, worker)
			}
			ownerToken, otherToken := strings.Repeat("A", 26), strings.Repeat("B", 26)
			claim := func(token string) protocol.LocalReviewClaim {
				t.Helper()
				body := protocol.LocalReviewClaimRequest{InstanceToken: token}
				req := newDaemonTokenRequest(http.MethodPost, "/relay/claim", body, testWorkspaceID, f.host)
				var result protocol.LocalReviewClaim
				testutil.Call(t, worker.ClaimLocalReviewRelay, testutil.WithURLParams(req, "runtimeId", f.runtime)).Want(http.StatusOK).JSON(&result)
				return result
			}
			enqueue := func(action string, transfer *protocol.WorkspaceTransferCommand) string {
				t.Helper()
				exchange, err := f.h.enqueueLocalReview(t.Context(), protocol.LocalReviewCommand{
					WorkspaceID: testWorkspaceID, RuntimeID: f.runtime, Action: action, WorkspaceTransfer: transfer,
				})
				require.NoError(t, err)
				if exchange.signal != nil {
					t.Cleanup(func() { exchange.signal.release(t.Context(), exchange.command) })
				}
				return exchange.command.ID
			}
			initial := enqueue(protocol.WorkspaceTransferOffer, &protocol.WorkspaceTransferCommand{Windowed: true, RequireClaimantInstance: true})
			require.Nil(t, claim("").Command)
			offer := claim(ownerToken).Command
			require.NotNil(t, offer)
			require.Equal(t, initial, offer.ID)
			require.Equal(t, protocol.LocalReviewInstance(ownerToken), offer.WorkspaceTransfer.ClaimantInstance)
			session := protocol.WorkspaceDownloadSessionID(offer.WorkspaceTransfer.ClaimantInstance, strings.Repeat("c", 48))
			actions := []string{protocol.WorkspaceTransferAnswer, protocol.WorkspaceTransferRenew, protocol.WorkspaceTransferCancel}
			for _, action := range actions {
				enqueue(action, &protocol.WorkspaceTransferCommand{SessionID: session})
			}
			resume := enqueue(protocol.WorkspaceTransferOffer, &protocol.WorkspaceTransferCommand{
				Windowed: true, Resume: &protocol.WorkspaceDownloadResumeRequest{Offset: protocol.WorkspaceDownloadWindowBytes, SHA256: strings.Repeat("d", 64)},
			})
			legacy := enqueue(protocol.WorkspaceItemAction, nil)
			unbound := claim("")
			require.NotNil(t, unbound.Command)
			require.Equal(t, legacy, unbound.Command.ID)
			require.False(t, unbound.HasMore)
			other := claim(otherToken)
			require.NotNil(t, other.Command)
			require.Equal(t, resume, other.Command.ID)
			require.Equal(t, protocol.LocalReviewInstance(otherToken), other.Command.WorkspaceTransfer.ClaimantInstance)
			require.False(t, other.HasMore)
			for _, action := range actions {
				owner := claim(ownerToken).Command
				require.NotNil(t, owner)
				require.Equal(t, action, owner.Action)
				require.Equal(t, session, owner.WorkspaceTransfer.SessionID)
			}
			require.Nil(t, claim(ownerToken).Command)
			for _, action := range []string{protocol.WorkspaceTransferReceiveStatus, protocol.WorkspaceTransferReceiveCancel,
				protocol.WorkspaceFolderHandoffReceiveStatus, protocol.WorkspaceFolderHandoffReceiveCancel} {
				receive, err := f.h.enqueueLocalReview(t.Context(), protocol.LocalReviewCommand{
					WorkspaceID: testWorkspaceID, RuntimeID: f.runtime, Action: action,
					WorkspaceTransferReceive: &protocol.WorkspaceTransferReceiveCommand{SessionID: session},
				})
				require.NoError(t, err)
				if receive.signal != nil {
					t.Cleanup(func() { receive.signal.release(t.Context(), receive.command) })
				}
				require.Nil(t, claim("").Command)
				require.Nil(t, claim(otherToken).Command)
				seen := claim(ownerToken).Command
				require.NotNil(t, seen)
				require.Equal(t, receive.command.ID, seen.ID)
			}
			for _, action := range []string{protocol.WorkspaceReviewPeerRefresh, protocol.WorkspaceReviewPeerClose} {
				review, err := f.h.enqueueLocalReview(t.Context(), protocol.LocalReviewCommand{
					WorkspaceID: testWorkspaceID, RuntimeID: f.runtime, Action: action,
					WorkspaceReviewPeer: &protocol.WorkspaceReviewPeerCommand{ClaimantInstance: offer.WorkspaceTransfer.ClaimantInstance},
				})
				require.NoError(t, err)
				if review.signal != nil {
					t.Cleanup(func() { review.signal.release(t.Context(), review.command) })
				}
				require.Nil(t, claim("").Command)
				require.Nil(t, claim(otherToken).Command)
				seen := claim(ownerToken).Command
				require.NotNil(t, seen)
				require.Equal(t, review.command.ID, seen.ID)
			}
			gitSession := protocol.WorkspaceGitHandoffSessionID(protocol.LocalReviewInstance(ownerToken), uuid.New())
			for _, lookupOnly := range []bool{false, true} {
				git, err := f.h.enqueueLocalReview(t.Context(), protocol.LocalReviewCommand{
					WorkspaceID: testWorkspaceID, RuntimeID: f.runtime, Action: protocol.WorkspaceGitHandoffTargetStatus,
					WorkspaceGitHandoff: &protocol.WorkspaceGitHandoffCommand{SessionID: gitSession, RecoverReceiptOnly: lookupOnly},
				})
				require.NoError(t, err)
				if git.signal != nil {
					t.Cleanup(func() { git.signal.release(t.Context(), git.command) })
				}
				require.Nil(t, claim("").Command)
				claimant := otherToken
				if !lookupOnly {
					require.Nil(t, claim(otherToken).Command)
					claimant = ownerToken
				}
				seen := claim(claimant).Command
				require.NotNil(t, seen)
				require.Equal(t, git.command.ID, seen.ID)
			}
		})
	}
}

func TestLocalReviewFileClaimKeepsQueuedBarriers(t *testing.T) {
	for _, backend := range []string{"memory", "redis"} {
		t.Run(backend, func(t *testing.T) {
			f := newWorkspaceReviewPeerHTTPFixture(t, true)
			if backend == "redis" {
				request, _, _ := newWorkspaceRelayRedisPair(t)
				f.h.UseSharedWorkspaceSignals(request)
			}
			enqueue := func(action string) *localReviewExchange {
				exchange, err := f.h.enqueueLocalReview(t.Context(), protocol.LocalReviewCommand{
					WorkspaceID: testWorkspaceID, RuntimeID: f.runtime, Action: action, Recursive: new(false),
				})
				require.NoError(t, err)
				if exchange.signal != nil {
					t.Cleanup(func() { exchange.signal.release(t.Context(), exchange.command) })
				}
				return exchange
			}
			// Under Redis, branches and shallow directory metadata share the queue.
			blockingAction := "file_operation"
			if backend == "redis" {
				blockingAction = "branches"
			}
			barrier := enqueue(blockingAction)
			directory := enqueue("workspace_files")
			claim := func(handler http.HandlerFunc) protocol.LocalReviewClaim {
				req := newDaemonTokenRequest(http.MethodPost, "/relay/claim", nil, testWorkspaceID, f.host)
				var result protocol.LocalReviewClaim
				testutil.Call(t, handler, testutil.WithURLParams(req, "runtimeId", f.runtime)).Want(http.StatusOK).JSON(&result)
				return result
			}
			require.Nil(t, claim(f.h.ClaimLocalReviewFileRead).Command)
			normal := claim(f.h.ClaimLocalReviewRelay).Command
			require.NotNil(t, normal)
			require.Equal(t, barrier.command.ID, normal.ID)
			bounded := claim(f.h.ClaimLocalReviewFileRead).Command
			require.NotNil(t, bounded)
			require.Equal(t, directory.command.ID, bounded.ID)
		})
	}
}

func TestLocalReviewRelayRoutesAndDiscardsCompletedData(t *testing.T) {
	// Given an in-flight request with no database or persistent store.
	var relay localReviewRelay
	command := protocol.LocalReviewCommand{WorkspaceID: "ws", RuntimeID: "runtime", TaskID: "task", Action: "read", CommandID: "client-operation"}
	pending, err := relay.enqueue(command)
	if err != nil {
		t.Fatal(err)
	}
	if got := relay.claim("other-workspace", "runtime"); got.Command != nil {
		t.Fatal("cross-workspace claim")
	}
	if got := relay.claim("ws", "other-runtime"); got.Command != nil {
		t.Fatal("cross-runtime claim")
	}
	claimed := relay.claim("ws", "runtime").Command
	if claimed == nil {
		t.Fatal("missing forwarded request")
	}
	if claimed.CommandID != "client-operation" || claimed.ID == claimed.CommandID {
		t.Fatal("relay confused transport correlation with operation identity")
	}
	result := protocol.LocalReviewResult{ClaimToken: claimed.ClaimToken, Snapshot: []byte(`{"id":"snapshot"}`)}
	if relay.complete("ws", "wrong-runtime", claimed.ID, result) {
		t.Fatal("accepted wrong runtime result")
	}
	wrongClaim := result
	wrongClaim.ClaimToken = "wrong"
	if relay.complete("ws", "runtime", claimed.ID, wrongClaim) {
		t.Fatal("accepted wrong claim")
	}
	// When the owning runtime reports and the requesting client consumes it.
	if !relay.complete("ws", "runtime", claimed.ID, result) {
		t.Fatal("rejected owner result")
	}
	got, err := relay.wait(context.Background(), pending)
	// Then the response arrives and neither request nor diff remains in the relay.
	if err != nil || string(got.Snapshot) != `{"id":"snapshot"}` {
		t.Fatal(got, err)
	}
	if len(relay.pending) != 0 {
		t.Fatal("relay retained completed data")
	}
	if relay.complete("ws", "runtime", claimed.ID, result) {
		t.Fatal("accepted expired response")
	}
}

func TestLocalReviewRelayCancellationDiscardsUnclaimedRequest(t *testing.T) {
	// Given a client disconnect before the runtime has claimed the request.
	var relay localReviewRelay
	pending, err := relay.enqueue(protocol.LocalReviewCommand{WorkspaceID: "ws", RuntimeID: "runtime"})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	// When the client wait is cancelled.
	_, err = relay.wait(ctx, pending)
	// Then no offline operation can later be claimed or executed.
	if !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	if relay.claim("ws", "runtime").Command != nil || len(relay.pending) != 0 {
		t.Fatal("cancelled request retained")
	}
}

func TestLocalReviewRelayBoundsPendingRequests(t *testing.T) {
	// Given a full relay with no responding runtime.
	var relay localReviewRelay
	var first *localReviewExchange
	for range localReviewRelayCapacity {
		exchange, err := relay.enqueue(protocol.LocalReviewCommand{WorkspaceID: "ws", RuntimeID: "runtime"})
		if err != nil {
			t.Fatal(err)
		}
		if first == nil {
			first = exchange
		}
	}
	// When another request arrives.
	_, err := relay.enqueue(protocol.LocalReviewCommand{WorkspaceID: "ws", RuntimeID: "runtime"})
	// Then memory growth is refused, and claim order remains FIFO.
	if !errors.Is(err, errLocalReviewRelayBusy) {
		t.Fatal(err)
	}
	claimed := relay.claim("ws", "runtime")
	if claimed.Command == nil || claimed.Command.ID != first.command.ID || !claimed.HasMore {
		t.Fatal("oldest request not claimed first")
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := relay.wait(ctx, first); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	if _, err := relay.enqueue(protocol.LocalReviewCommand{}); err != nil {
		t.Fatal("cancel did not free capacity", err)
	}
}
