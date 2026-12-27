package service

import (
	"context"
	"fmt"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

// ClaimTasksForRuntimes is the machine-level (MUL-4257) batch counterpart of
// ClaimTaskForRuntime: it claims up to maxTasks tasks across every runtime in
// runtimeIDs in a single call, so a daemon can poll for all of its runtimes
// with one HTTP request and a constant number of DB queries instead of one
// request (and one promote/reclaim/list cycle) per runtime.
//
// It preserves the exact per-runtime semantics, just set-ified:
//  1. promote due deferred tasks across the set (one UPDATE);
//  2. reclaim up to maxTasks stale-dispatched tasks across the set (one UPDATE)
//     — done before the empty-cache check because a lost claim response moves
//     the task out of `queued`, which the empty-queued cache cannot represent;
//  3. short-circuit runtimes whose empty-claim verdict is cached, sampling the
//     invalidation version for the rest BEFORE the candidate SELECT;
//  4. list queued candidates across the non-empty set (one SELECT);
//  5. mark still-empty runtimes so their next idle poll skips Postgres;
//  6. claim round-robin by agent via the runtime-scoped helper, preserving
//     per-(issue, agent) serialization, the agent concurrency cap, and every
//     dispatch side effect until maxTasks is reached.
//
// The returned slice contains both reclaimed and freshly-claimed tasks, each
// already carrying its runtime_id so the daemon routes it to the matching
// runtime locally.
func (s *TaskService) ClaimTasksForRuntimes(ctx context.Context, runtimeIDs []pgtype.UUID, maxTasks int, forceRecheckRuntimeIDs ...pgtype.UUID) ([]db.AgentTaskQueue, []string, error) {
	return s.ClaimTasksForRuntimesWithRecovery(ctx, runtimeIDs, maxTasks, nil, forceRecheckRuntimeIDs...)
}

// UndeliveredClaimRecovery is a daemon's report that it may have lost a claim
// response (GH #12028). HeldTaskIDs is every task the daemon holds; RuntimeIDs
// is the subset of the claimed runtimes pinned to that daemon, so no other
// process can hold their dispatched rows.
type UndeliveredClaimRecovery struct {
	RuntimeIDs  []pgtype.UUID
	HeldTaskIDs []pgtype.UUID
}

// ClaimTasksForRuntimesWithRecovery is ClaimTasksForRuntimes plus an optional
// step 2a: when recovery is non-nil, every dispatched, never-started task on
// recovery.RuntimeIDs that the daemon does not hold is redelivered at once,
// ahead of the time-based stale reclaim, instead of after the 90s recovery
// window. A nil recovery is exactly ClaimTasksForRuntimes.
func (s *TaskService) ClaimTasksForRuntimesWithRecovery(ctx context.Context, runtimeIDs []pgtype.UUID, maxTasks int, recovery *UndeliveredClaimRecovery, forceRecheckRuntimeIDs ...pgtype.UUID) ([]db.AgentTaskQueue, []string, error) {
	if len(runtimeIDs) == 0 || maxTasks <= 0 {
		return nil, nil, nil
	}

	// De-dup runtime IDs defensively so MarkEmpty/version bookkeeping stays
	// unambiguous even if a daemon ever sends a duplicate.
	seen := make(map[string]struct{}, len(runtimeIDs))
	uniqueIDs := make([]pgtype.UUID, 0, len(runtimeIDs))
	runtimeInSet := make(map[string]struct{}, len(runtimeIDs))
	for _, rid := range runtimeIDs {
		key := util.UUIDToString(rid)
		runtimeInSet[key] = struct{}{}
		if _, dup := seen[key]; dup {
			continue
		}
		seen[key] = struct{}{}
		uniqueIDs = append(uniqueIDs, rid)
	}

	claimed := make([]db.AgentTaskQueue, 0, maxTasks)

	// 1. Promote due deferred tasks across the whole set (promote-first, like
	// the singular path). Replay the per-row side effects the singular service
	// method PromoteDueDeferredTasksForRuntime performs — crucially
	// EmptyClaim.Bump (via NotifyTaskEnqueued → notifyTaskAvailable) so a
	// just-promoted deferred task invalidates its runtime's cached empty
	// verdict BEFORE the empty-cache filter in step 3; otherwise a stale
	// MarkEmpty from a prior idle poll would short-circuit the runtime and the
	// promoted task would sit unclaimed until the empty key's TTL. Also emits
	// the deferred→queued UI event and the enqueue analytics sample.
	s.cancelSupersededDeferredRetries(ctx, uniqueIDs)
	promoted, err := s.Queries.PromoteDueDeferredTasksForRuntimes(ctx, uniqueIDs)
	if isDuplicatePendingTaskErr(err) {
		// Same tolerance as the single-runtime path, and it matters more here:
		// one contended row would otherwise fail the claim for EVERY runtime in
		// the batch. Promote nothing this tick and let the claim continue.
		slog.Info("promote deferred tasks (batch): slot taken by a concurrent enqueue, skipping this tick")
		promoted = nil
	} else if err != nil {
		s.recordClaimDecision(pgtype.UUID{}, pgtype.UUID{}, claimOutcomeErrorPromoteDeferred, claimScope{claimPath: claimPathBatch}, claimDecisionDetail{})
		return nil, nil, fmt.Errorf("promote deferred tasks: %w", err)
	}
	for _, task := range promoted {
		slog.Info("deferred task promoted (batch)",
			"task_id", util.UUIDToString(task.ID),
			"runtime_id", util.UUIDToString(task.RuntimeID),
			"agent_id", util.UUIDToString(task.AgentID),
		)
		s.broadcastTaskEvent(ctx, protocol.EventTaskQueued, task)
		s.NotifyTaskEnqueued(ctx, task)
	}

	// A recovering daemon told us what it holds; step 2 must not hand any of
	// it back either, even when its prepare lease has lapsed.
	var heldTaskIDs []pgtype.UUID
	if recovery != nil {
		heldTaskIDs = recovery.HeldTaskIDs
	}

	// 2a. Redeliver what the daemon reports it never received. Not gated by
	// ReclaimCheck: the daemon only asks after a claim whose response it may
	// have lost, so this UPDATE runs once per such event, not per poll. Its
	// tasks go through the same tracking as a stale reclaim below.
	if recovery != nil && len(recovery.RuntimeIDs) > 0 {
		recoverCheckAfter := time.Now().Add(claimResponseRecoveryWindow + ReclaimCheckHintSafetyMargin)
		recovered, err := s.Queries.RecoverUndeliveredDispatchedTasks(ctx, db.RecoverUndeliveredDispatchedTasksParams{
			RuntimeIds:         recovery.RuntimeIDs,
			HeldTaskIds:        recovery.HeldTaskIDs,
			PrepareLeaseSecs:   prepareLeaseDuration.Seconds(),
			DeliveryWindowSecs: DispatchDeliveryWindow.Seconds(),
			MaxTasks:           int32(maxTasks),
		})
		if err != nil {
			s.recordClaimDecision(pgtype.UUID{}, pgtype.UUID{}, "error_reclaim_dispatched", claimScope{claimPath: claimPathBatch}, claimDecisionDetail{})
			return nil, nil, fmt.Errorf("recover undelivered dispatched tasks: %w", err)
		}
		for i := range recovered {
			s.trackTaskForReclaim(recovered[i], recoverCheckAfter)
			if !s.allowSupervisionRedelivery(ctx, recovered[i]) {
				continue
			}
			claimed = append(claimed, recovered[i])
			s.recordClaimDecision(recovered[i].AgentID, recovered[i].RuntimeID, "reclaimed_dispatched", claimScope{claimPath: claimPathBatch}, claimDecisionDetail{})
			slog.Info("undelivered dispatched task recovered (batch)",
				"task_id", util.UUIDToString(recovered[i].ID),
				"runtime_id", util.UUIDToString(recovered[i].RuntimeID),
				"agent_id", util.UUIDToString(recovered[i].AgentID),
			)
		}
		if len(claimed) >= maxTasks {
			// Same early return as a full stale reclaim below: nothing was
			// scanned, so no forced runtime is acknowledged.
			return claimed[:maxTasks], nil, nil
		}
	}

	// 2. Reclaim lost-response dispatched tasks when any runtime's task schedule
	// or bounded DB backstop is due. The query always receives the complete
	// machine-level set so per-runtime backstops stay aligned and fixed UPDATE
	// setup/locking cost is paid at a predictable cadence. A nil/missing/failed
	// cache preserves the historical query path.
	runtimeKeys := make([]string, 0, len(uniqueIDs))
	for _, rid := range uniqueIDs {
		runtimeKeys = append(runtimeKeys, util.UUIDToString(rid))
	}
	checkStarted := time.Now()
	dueKeys := s.ReclaimCheck.DueRuntimeIDs(ctx, runtimeKeys, checkStarted)
	var reclaimed []db.AgentTaskQueue
	var reclaimCheckAfter time.Time
	if len(dueKeys) > 0 {
		reclaimCheckAfter = time.Now().Add(claimResponseRecoveryWindow + ReclaimCheckHintSafetyMargin)
		reclaimed, err = s.Queries.ReclaimStaleDispatchedTasksForRuntimes(ctx, db.ReclaimStaleDispatchedTasksForRuntimesParams{
			RuntimeIds:         uniqueIDs,
			ExcludeTaskIds:     heldTaskIDs,
			ClaimRecoverySecs:  claimResponseRecoveryWindow.Seconds(),
			PrepareLeaseSecs:   prepareLeaseDuration.Seconds(),
			DeliveryWindowSecs: DispatchDeliveryWindow.Seconds(),
			MaxTasks:           int32(maxTasks - len(claimed)),
		})
		if err != nil {
			s.recordClaimDecision(pgtype.UUID{}, pgtype.UUID{}, claimOutcomeErrorReclaimDispatched, claimScope{claimPath: claimPathBatch}, claimDecisionDetail{})
			if len(claimed) > 0 {
				// Step 2a already committed redeliveries; dropping them here
				// would lose the response a second time.
				slog.Error("batch claim: stale reclaim failed after recovering undelivered tasks; returning them to avoid loss",
					"error", err, "claimed", len(claimed))
				return claimed, nil, nil
			}
			return nil, nil, fmt.Errorf("reclaim stale dispatched tasks: %w", err)
		}
		// The UPDATE's fixed setup/locking cost dominates array width. Query and
		// advance the complete machine-level set together so per-runtime backstops
		// cannot drift into one UPDATE on almost every daemon poll.
		s.ReclaimCheck.MarkChecked(
			ctx,
			runtimeKeys,
			checkStarted,
			time.Now().Add(ReclaimCheckRetryInterval),
		)
	}
	for i := range reclaimed {
		s.trackTaskForReclaim(reclaimed[i], reclaimCheckAfter)
		if !s.allowSupervisionRedelivery(ctx, reclaimed[i]) {
			continue
		}
		claimed = append(claimed, reclaimed[i])
		s.recordClaimDecision(reclaimed[i].AgentID, reclaimed[i].RuntimeID, claimOutcomeReclaimedDispatched, claimScope{claimPath: claimPathBatch}, claimDecisionDetail{})
		slog.Info("stale dispatched task reclaimed (batch)",
			"task_id", util.UUIDToString(reclaimed[i].ID),
			"runtime_id", util.UUIDToString(reclaimed[i].RuntimeID),
			"agent_id", util.UUIDToString(reclaimed[i].AgentID),
		)
	}
	if len(claimed) >= maxTasks {
		return claimed[:maxTasks], nil, nil
	}

	// 3. Empty-cache short-circuit + version sampling for the remaining runtimes.
	nonEmpty := make([]pgtype.UUID, 0, len(uniqueIDs))
	versions := make(map[string]int64, len(uniqueIDs))
	forceRecheck := make(map[string]bool, len(forceRecheckRuntimeIDs))
	for _, id := range forceRecheckRuntimeIDs {
		forceRecheck[util.UUIDToString(id)] = true
	}
	forceRechecked := make([]string, 0, len(forceRecheck))
	// One pipelined round trip probes every runtime in the batch (runtimeKeys
	// is index-aligned with uniqueIDs), instead of one or more per runtime.
	emptyProbes := s.EmptyClaim.Probe(ctx, runtimeKeys)
	for i, rid := range uniqueIDs {
		key := runtimeKeys[i]
		_, forced := forceRecheck[key]
		if !forced && emptyProbes[i].Empty {
			continue
		}
		versions[key] = emptyProbes[i].Version
		nonEmpty = append(nonEmpty, rid)
	}
	if len(nonEmpty) == 0 {
		s.recordClaimDecision(pgtype.UUID{}, pgtype.UUID{}, claimOutcomeEmptyCacheHit, claimScope{claimPath: claimPathBatch}, claimDecisionDetail{})
		return claimed, forceRechecked, nil
	}

	// 4. One candidate SELECT across the non-empty set.
	candidates, err := s.Queries.ListQueuedClaimCandidatesByRuntimes(ctx, nonEmpty)
	if err != nil {
		s.recordClaimDecision(pgtype.UUID{}, pgtype.UUID{}, claimOutcomeErrorList, claimScope{claimPath: claimPathBatch}, claimDecisionDetail{})
		// Steps 2/6 commit reclaimed/claimed tasks in their own transactions,
		// so `claimed` may already hold tasks dispatched server-side. Dropping
		// them with a 500 makes the daemon HTTP-fall-back and claim a SECOND
		// batch into the same free slots (the first batch then waits for stale
		// reclaim) — the same double-claim this PR set out to remove
		// (MUL-4257). Prefer partial success: hand back what committed so the
		// handler finalizes and returns it; the errored candidates stay queued
		// for the next poll.
		if len(claimed) > 0 {
			slog.Error("batch claim: candidate query failed after partial success; returning claimed tasks to avoid loss",
				"error", err, "claimed", len(claimed))
			return claimed, forceRechecked, nil
		}
		return nil, nil, fmt.Errorf("list queued claim candidates: %w", err)
	}

	// 5. Mark runtimes with zero candidates empty so their next idle poll skips
	// Postgres. Runtimes that had at least one candidate are intentionally not
	// marked (positive results always re-check the DB, matching the singular
	// path).
	withCandidates := make(map[string]struct{}, len(candidates))
	for i := range candidates {
		withCandidates[util.UUIDToString(candidates[i].RuntimeID)] = struct{}{}
	}
	idleVersions := make(map[string]int64, len(nonEmpty))
	for _, rid := range nonEmpty {
		key := util.UUIDToString(rid)
		if _, ok := withCandidates[key]; !ok {
			idleVersions[key] = versions[key]
			// The runtime is confirmed idle and its cache entry is re-armed
			// below from a real SELECT, so the force hint has done its job:
			// acknowledge it and let the daemon drop it (#7452). A forced runtime
			// that DID yield candidates is intentionally left unacknowledged: it
			// stays forced until a later scan comes back empty, which is what makes
			// the contract independent of any Redis repair write succeeding.
			if _, forced := forceRecheck[key]; forced {
				forceRechecked = append(forceRechecked, key)
			}
		}
	}
	// Every idle runtime's verdict goes out on one pipelined round trip.
	s.EmptyClaim.MarkEmptyMany(ctx, idleVersions)
	if len(candidates) == 0 {
		s.recordClaimDecision(pgtype.UUID{}, pgtype.UUID{}, claimOutcomeEmptyDB, claimScope{claimPath: claimPathBatch}, claimDecisionDetail{})
		return claimed, forceRechecked, nil
	}
	candidateCounts := make(map[string]int, len(candidates))
	for _, candidate := range candidates {
		candidateCounts[util.UUIDToString(candidate.AgentID)]++
	}
	// 6. Give each agent a turn before filling its remaining capacity.
	// A successful agent rejoins the tail; a full or locked agent drops out.
	triedAgents := make(map[string]struct{}, len(candidates))
	agentCandidates := make([]db.AgentTaskQueue, 0, len(candidates))
	var claimErr error
	for i := range candidates {
		agentKey := util.UUIDToString(candidates[i].AgentID)
		if _, tried := triedAgents[agentKey]; tried {
			continue
		}
		triedAgents[agentKey] = struct{}{}
		agentCandidates = append(agentCandidates, candidates[i])
	}
	for i := 0; i < len(agentCandidates) && len(claimed) < maxTasks; i++ {
		candidate := agentCandidates[i]
		task, err := s.claimTask(ctx, candidate.AgentID, candidate.RuntimeID, claimScope{claimPath: claimPathBatch, candidates: candidateCounts[util.UUIDToString(candidate.AgentID)]})
		if err != nil {
			if claimErr == nil {
				claimErr = fmt.Errorf("claim task: %w", err)
			}
			slog.Warn("batch claim: agent claim failed; continuing independent agents",
				"error", err, "agent_id", util.UUIDToString(candidate.AgentID), "claimed", len(claimed))
			if ctx.Err() != nil {
				break
			}
			continue
		}
		if task == nil {
			continue
		}
		// The SQL claim is scoped to the candidate runtime. Retain this guard as
		// a defensive contract check so a future query change cannot route work
		// to a runtime this daemon does not host.
		if _, ok := runtimeInSet[util.UUIDToString(task.RuntimeID)]; !ok {
			continue
		}
		claimed = append(claimed, *task)
		agentCandidates = append(agentCandidates, candidate)
	}

	// Never discard claims already committed by earlier agents or reclamation.
	if len(claimed) == 0 && claimErr != nil {
		return nil, forceRechecked, claimErr
	}
	return claimed, forceRechecked, nil
}
