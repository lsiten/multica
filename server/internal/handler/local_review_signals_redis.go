package handler

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/redis/go-redis/v9"
)

const (
	localReviewSignalTTL     = 45 * time.Second
	localReviewSignalRedisIO = 2 * time.Second
	// A managed mutation can run for three minutes and report after its API waiter exits.
	workspaceFileClaimResultTTL = 5 * time.Minute
	// Keep proof of an unclaimed command briefly after its dispatch deadline.
	workspaceFileUnclaimedProofTTL = 15 * time.Second
	maxLocalReviewSignalBytes      = 128 << 10
)

var errLocalReviewSignalSize = errors.New("workspace signaling envelope exceeds size limit")
var errWorkspaceFileSignalUnclaimed = errors.New("workspace file command withdrawn before claim")

type localReviewSignals struct {
	redis redis.UniversalClient
	slots chan struct{}
}

type localReviewSignalExchange struct {
	store *localReviewSignals
	sub   *redis.PubSub
}

// UseSharedWorkspaceSignals shares workspace control and bounded metadata
// through Redis. Review bodies stay on the bounded in-process relay.
func (h *Handler) UseSharedWorkspaceSignals(client redis.UniversalClient) {
	h.localReviewRelay.signals = &localReviewSignals{
		redis: client, slots: make(chan struct{}, localReviewRelayCapacity),
	}
}

func isSharedWorkspaceRelayCommand(command protocol.LocalReviewCommand) bool {
	return sharedReviewMetadata(command) != "" ||
		command.Action == protocol.WorkspaceItemAction || command.Action == protocol.WorkspaceLocalHandoffCopy ||
		command.Action == protocol.WorkspaceLocalHandoffRecoverMove ||
		protocol.IsWorkspaceReviewPeerAction(command.Action) ||
		protocol.IsWorkspaceTransferAction(command.Action) || protocol.IsWorkspaceGitHandoffAction(command.Action)
}

func workspaceSignalKeys(workspaceID, runtimeID, commandID string) []string {
	prefix := "mul:workspace-signals:{" + workspaceID + ":" + runtimeID + "}:"
	return []string{prefix + "pending", prefix + "command:" + commandID}
}

func workspaceSignalCommandKeys(command protocol.LocalReviewCommand) []string {
	keys := workspaceSignalKeys(command.WorkspaceID, command.RuntimeID, command.ID)
	if instance := command.RelayInstance(); instance != "" {
		keys[0] += ":" + instance
	} else if command.RequiresRelayInstance() {
		keys[0] += ":instance-aware"
	}
	return keys
}

func workspaceSignalQueues(workspaceID, runtimeID, instance string) []string {
	shared := workspaceSignalKeys(workspaceID, runtimeID, "")[0]
	if instance == "" {
		return []string{shared}
	}
	return []string{shared + ":" + instance, shared + ":instance-aware", shared}
}

func (store *localReviewSignals) enqueue(ctx context.Context, command protocol.LocalReviewCommand) (*localReviewExchange, error) {
	select {
	case store.slots <- struct{}{}:
	default:
		return nil, errLocalReviewRelayBusy
	}
	kind := sharedReviewMetadata(command)
	if kind == sharedFileOperation || kind == sharedTrashPage {
		command = sharedWorkspaceFileCommand(command)
	}
	stampLocalReviewClaim(&command)
	if kind == sharedFileOperation && command.FileOperationID != "" {
		command.ID = workspaceFileRelayIDPrefix + command.FileOperationID
	}
	command.CancellationSupported = true
	keys := workspaceSignalCommandKeys(command)
	payload, err := json.Marshal(command)
	if err != nil || len(payload) > maxLocalReviewSignalBytes {
		<-store.slots
		return nil, errLocalReviewSignalSize
	}
	operation, cancel := context.WithTimeout(ctx, localReviewSignalRedisIO)
	defer cancel()
	sub := store.redis.Subscribe(operation, keys[1])
	signal := &localReviewSignalExchange{store: store, sub: sub}
	if _, err = sub.ReceiveTimeout(operation, localReviewSignalRedisIO); err == nil {
		var admitted int
		admitted, err = enqueueWorkspaceSignal.Run(operation, store.redis, keys,
			command.ID, command.ClaimToken, payload, localReviewSignalTTL.Milliseconds(), localReviewRelayCapacity,
			string(kind), command.IsWorkspaceFileRelayRead(), workspaceFileUnclaimedProofTTL.Milliseconds()).Int()
		if err == nil && admitted == 1 {
			return &localReviewExchange{command: command, signal: signal}, nil
		}
	}
	if signal.release(ctx, command) {
		err = errors.Join(err, errWorkspaceFileSignalUnclaimed)
	}
	if err != nil {
		return nil, fmt.Errorf("enqueue workspace signal: %w", err)
	}
	return nil, errLocalReviewRelayBusy
}

func (exchange *localReviewSignalExchange) wait(ctx context.Context, command protocol.LocalReviewCommand) (_ protocol.LocalReviewResult, err error) {
	defer func() {
		if exchange.release(ctx, command) && err != nil {
			err = errors.Join(err, errWorkspaceFileSignalUnclaimed)
		}
	}()
	var result protocol.LocalReviewResult
	events := exchange.sub.ChannelWithSubscriptions()
	key := workspaceSignalKeys(command.WorkspaceID, command.RuntimeID, command.ID)[1]
	for {
		select {
		case <-ctx.Done():
			return result, ctx.Err()
		case _, ok := <-events:
			if !ok {
				return result, errors.New("workspace signal subscription closed")
			}
		}
		// A subscription event also checks for a result published while Redis was reconnecting.
		raw, err := exchange.store.redis.HGet(ctx, key, "result").Bytes()
		if errors.Is(err, redis.Nil) {
			continue
		}
		if err != nil {
			return result, fmt.Errorf("read workspace signal result: %w", err)
		}
		if err := json.Unmarshal(raw, &result); err != nil {
			return result, fmt.Errorf("decode workspace signal result: %w", err)
		}
		return result, nil
	}
}

func (exchange *localReviewSignalExchange) release(ctx context.Context, command protocol.LocalReviewCommand) bool {
	defer func() { <-exchange.store.slots }()
	if err := exchange.sub.Close(); err != nil {
		slog.Debug("close workspace signal subscription", "error", err)
	}
	cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), localReviewSignalRedisIO)
	defer cancel()
	keys := workspaceSignalCommandKeys(command)
	unclaimed, err := removeWorkspaceSignal.Run(cleanup, exchange.store.redis, keys, command.ID, command.ClaimToken).Bool()
	if err != nil {
		slog.Warn("remove expired workspace signal", "error", err)
		return false
	}
	return unclaimed
}

func (store *localReviewSignals) claim(ctx context.Context, workspaceID, runtimeID, instance string, fileReadsOnly bool) (protocol.LocalReviewClaim, error) {
	ctx, cancel := context.WithTimeout(ctx, localReviewSignalRedisIO)
	defer cancel()
	queues := workspaceSignalQueues(workspaceID, runtimeID, instance)
	for range localReviewRelayCapacity {
		var queue, id string
		var err error
		if len(queues) == 1 {
			queue = queues[0]
			id, err = store.redis.LIndex(ctx, queue, 0).Result()
		} else {
			var next []string
			next, err = nextWorkspaceSignal.Run(ctx, store.redis, queues).StringSlice()
			if err == nil {
				if len(next) != 2 {
					return protocol.LocalReviewClaim{}, errors.New("invalid workspace signal candidate")
				}
				queue, id = next[0], next[1]
			}
		}
		if errors.Is(err, redis.Nil) {
			return protocol.LocalReviewClaim{}, nil
		}
		if err != nil {
			return protocol.LocalReviewClaim{}, fmt.Errorf("find pending workspace signal: %w", err)
		}
		keys := workspaceSignalKeys(workspaceID, runtimeID, id)
		keys[0] = queue
		keys = append(keys, queues...)
		reply, err := claimWorkspaceSignal.Run(ctx, store.redis, keys, id, fileReadsOnly, workspaceFileClaimResultTTL.Milliseconds()).StringSlice()
		if errors.Is(err, redis.Nil) {
			continue
		}
		if err != nil {
			return protocol.LocalReviewClaim{}, fmt.Errorf("claim workspace signal: %w", err)
		}
		if len(reply) == 0 {
			return protocol.LocalReviewClaim{HasMore: true}, nil
		}
		if len(reply) != 2 {
			return protocol.LocalReviewClaim{}, errors.New("invalid workspace signal claim")
		}
		var command protocol.LocalReviewCommand
		if err := json.Unmarshal([]byte(reply[0]), &command); err != nil {
			return protocol.LocalReviewClaim{}, fmt.Errorf("decode workspace signal command: %w", err)
		}
		return protocol.LocalReviewClaim{Command: &command, HasMore: reply[1] == "1"}, nil
	}
	return protocol.LocalReviewClaim{}, nil
}

func (store *localReviewSignals) pending(ctx context.Context, workspaceID, runtimeID, instance string) bool {
	ctx, cancel := context.WithTimeout(ctx, localReviewSignalRedisIO)
	defer cancel()
	_, err := nextWorkspaceSignal.Run(ctx, store.redis, workspaceSignalQueues(workspaceID, runtimeID, instance)).Result()
	return err == nil
}

func (store *localReviewSignals) active(ctx context.Context, command protocol.LocalReviewCommand) (bool, error) {
	ctx, cancel := context.WithTimeout(ctx, localReviewSignalRedisIO)
	defer cancel()
	key := workspaceSignalKeys(command.WorkspaceID, command.RuntimeID, command.ID)[1]
	return activeWorkspaceSignal.Run(ctx, store.redis, []string{key}, command.ClaimToken).Bool()
}

func (store *localReviewSignals) complete(ctx context.Context, workspaceID, runtimeID, id string, result protocol.LocalReviewResult) (bool, error) {
	ctx, cancel := context.WithTimeout(ctx, localReviewSignalRedisIO)
	defer cancel()
	key := workspaceSignalKeys(workspaceID, runtimeID, id)[1]
	receipt := protocol.LocalReviewResult{
		ClaimToken: result.ClaimToken, Error: result.Error, WorkspaceItem: result.WorkspaceItem,
		EffectsUnknown: result.EffectsUnknown, FileOperationRejected: result.FileOperationRejected,
		FileOperationDestinationExists: result.FileOperationDestinationExists,
		WorkspaceLocalHandoff:          result.WorkspaceLocalHandoff,
		WorkspaceReviewPeer:            result.WorkspaceReviewPeer, WorkspaceTransfer: result.WorkspaceTransfer,
		WorkspaceTransferReceive: result.WorkspaceTransferReceive, WorkspaceGitHandoff: result.WorkspaceGitHandoff,
	}
	limit := maxLocalReviewSignalBytes
	if len(result.Page) != 0 || len(result.Branches) != 0 {
		kind, err := workspaceSignalMetadataKind.Run(ctx, store.redis, []string{key}, result.ClaimToken).Text()
		if err != nil && !errors.Is(err, redis.Nil) {
			return false, fmt.Errorf("read workspace metadata kind: %w", err)
		}
		if kind == string(sharedFileOperation) && receipt.Error != "" {
			// Dropping the body must not turn contradictory evidence into a confirmed refusal.
			receipt.FileOperationRejected = false
			receipt.FileOperationDestinationExists = false
		}
		if kind != "" && receipt.Error == "" {
			limit = maxSharedMetadataBytes
			receipt = protocol.LocalReviewResult{ClaimToken: result.ClaimToken}
			if len(result.Page) > limit {
				receipt.Error = "workspace metadata page exceeds relay limit"
			} else if err := setSharedMetadata(sharedMetadataKind(kind), &receipt, &result); err != nil {
				receipt.Error = "invalid workspace metadata page"
			}
		}
	}
	raw, err := json.Marshal(receipt)
	if err == nil && len(raw) > limit && limit == maxSharedMetadataBytes {
		raw, err = json.Marshal(protocol.LocalReviewResult{
			ClaimToken: result.ClaimToken, Error: "workspace metadata page exceeds relay limit",
		})
	}
	if err != nil || len(raw) > limit {
		return false, errLocalReviewSignalSize
	}
	return completeWorkspaceSignal.Run(ctx, store.redis, []string{key}, result.ClaimToken, raw, localReviewSignalTTL.Milliseconds()).Bool()
}
