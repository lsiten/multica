package handler

import (
	"context"
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/redis/go-redis/v9"
	"github.com/stretchr/testify/require"
)

func TestWorkspaceSignalRecoversResultAfterRedisSubscriberDisconnect(t *testing.T) {
	requestRedis, daemonRedis, subscriberName := newWorkspaceRelayRedisPair(t)
	ctx, cancel := context.WithTimeout(t.Context(), 12*time.Second)
	defer cancel()
	request := &Handler{localReviewRelay: &localReviewRelay{}}
	request.UseSharedWorkspaceSignals(requestRedis)
	daemon := &Handler{localReviewRelay: &localReviewRelay{}}
	daemon.UseSharedWorkspaceSignals(daemonRedis)

	command := protocol.LocalReviewCommand{
		WorkspaceID: uuid.NewString(), RuntimeID: uuid.NewString(), Action: protocol.WorkspaceReviewPeerRefresh,
		WorkspaceReviewPeer: &protocol.WorkspaceReviewPeerCommand{SessionID: uuid.NewString()},
	}
	exchange, err := request.enqueueLocalReview(ctx, command)
	require.NoError(t, err)
	waited := false
	t.Cleanup(func() {
		if !waited {
			exchange.signal.release(t.Context(), exchange.command)
		}
	})
	received, err := daemon.localReviewRelay.signals.claim(ctx, command.WorkspaceID, command.RuntimeID, "", false)
	require.NoError(t, err)
	require.NotNil(t, received.Command)

	// The requester is subscribed, but its reader has not yet started. Closing
	// that exact Redis connection ensures the publish happens before resubscribe.
	require.EqualValues(t, 1, disconnectWorkspaceTestSubscriber(t, ctx, daemonRedis, subscriberName))
	receipt := protocol.LocalReviewResult{
		ClaimToken: received.Command.ClaimToken,
		WorkspaceReviewPeer: &protocol.WorkspaceReviewPeerResult{
			SessionID: command.WorkspaceReviewPeer.SessionID,
			ExpiresAt: time.Now().Add(time.Minute).UTC(),
		},
	}
	accepted, err := daemon.localReviewRelay.signals.complete(ctx, command.WorkspaceID, command.RuntimeID, received.Command.ID, receipt)
	require.NoError(t, err)
	require.True(t, accepted)

	waited = true
	actual, err := request.localReviewRelay.wait(ctx, exchange)
	require.NoError(t, err)
	require.Equal(t, receipt.WorkspaceReviewPeer, actual.WorkspaceReviewPeer)
	require.Equal(t, receipt.ClaimToken, actual.ClaimToken)
	key := workspaceSignalKeys(command.WorkspaceID, command.RuntimeID, received.Command.ID)[1]
	require.ErrorIs(t, daemonRedis.HGet(ctx, key, "result").Err(), redis.Nil)
	t.Log("waiting API recovered the stored receipt after a result was published with its Redis subscription disconnected")
}

func TestWorkspaceSignalAbandonmentRetainsOnlyClaimedFileMutations(t *testing.T) {
	requestRedis, _, _ := newWorkspaceRelayRedisPair(t)
	handler := &Handler{localReviewRelay: &localReviewRelay{}}
	handler.UseSharedWorkspaceSignals(requestRedis)
	signals := handler.localReviewRelay.signals
	for _, tc := range []struct {
		name, action           string
		claim, keep, loseProof bool
	}{
		{"queued mutation", "file_operation", false, false, false},
		{"missing queued proof", "file_operation", false, false, true},
		{"claimed read", "workspace_files", true, false, false},
		{"claimed mutation", "file_operation", true, true, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := t.Context()
			command := protocol.LocalReviewCommand{
				WorkspaceID: uuid.NewString(), RuntimeID: uuid.NewString(), Action: tc.action, Recursive: new(false),
			}
			if tc.action == "file_operation" {
				command.FileOperationID = uuid.NewString()
				command.FileOperation = &protocol.WorkspaceFileOperation{Kind: protocol.WorkspaceCreateFile, Path: "test.txt"}
			}
			exchange, err := handler.enqueueLocalReview(ctx, command)
			require.NoError(t, err)
			require.NotNil(t, exchange.signal)
			released := false
			t.Cleanup(func() {
				if !released {
					exchange.signal.release(t.Context(), exchange.command)
				}
			})
			if tc.claim {
				claim, err := signals.claim(ctx, command.WorkspaceID, command.RuntimeID, "", false)
				require.NoError(t, err)
				require.NotNil(t, claim.Command)
				require.Equal(t, exchange.command.ID, claim.Command.ID)
			}
			key := workspaceSignalKeys(command.WorkspaceID, command.RuntimeID, exchange.command.ID)[1]
			if tc.loseProof {
				require.NoError(t, requestRedis.Del(ctx, key).Err())
			}
			expired, cancel := context.WithDeadline(ctx, time.Now().Add(-time.Second))
			released = true
			_, err = handler.localReviewRelay.wait(expired, exchange)
			cancel()
			require.ErrorIs(t, err, context.DeadlineExceeded)
			require.Equal(t, !tc.claim && !tc.loseProof && tc.action == "file_operation", errors.Is(err, errWorkspaceFileSignalUnclaimed))
			if tc.keep {
				remaining, err := requestRedis.PTTL(ctx, key).Result()
				require.NoError(t, err)
				require.Positive(t, remaining)
				require.NoError(t, requestRedis.PExpire(ctx, key, time.Millisecond).Err())
				require.Eventually(t, func() bool {
					return requestRedis.Exists(ctx, key).Val() == 0
				}, time.Second, 10*time.Millisecond)
				accepted, err := signals.complete(ctx, command.WorkspaceID, command.RuntimeID, exchange.command.ID, protocol.LocalReviewResult{ClaimToken: exchange.command.ClaimToken})
				require.NoError(t, err)
				require.False(t, accepted)
			} else {
				require.ErrorIs(t, requestRedis.HGet(ctx, key, "token").Err(), redis.Nil)
			}
			require.False(t, signals.pending(ctx, command.WorkspaceID, command.RuntimeID, ""))
		})
	}
}

func disconnectWorkspaceTestSubscriber(t *testing.T, ctx context.Context, client redis.UniversalClient, subscriberName string) int64 {
	t.Helper()
	var disconnected atomic.Int64
	closeOnNode := func(ctx context.Context, node *redis.Client) error {
		raw, err := node.Do(ctx, "CLIENT", "LIST", "TYPE", "PUBSUB").Text()
		if err != nil {
			return err
		}
		for _, line := range strings.Split(raw, "\n") {
			var id string
			named := false
			for _, field := range strings.Fields(line) {
				key, value, _ := strings.Cut(field, "=")
				switch key {
				case "id":
					id = value
				case "name":
					named = value == subscriberName
				}
			}
			if id != "" && named {
				count, err := node.Do(ctx, "CLIENT", "KILL", "ID", id).Int64()
				if err != nil {
					return err
				}
				disconnected.Add(count)
			}
		}
		return nil
	}
	switch typed := client.(type) {
	case *redis.ClusterClient:
		require.NoError(t, typed.ForEachMaster(ctx, closeOnNode))
	case *redis.Client:
		require.NoError(t, closeOnNode(ctx, typed))
	default:
		t.Fatalf("unsupported test Redis client %T", client)
	}
	return disconnected.Load()
}
