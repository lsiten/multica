package service

import (
	"errors"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/auth"
	"github.com/multica-ai/multica/server/internal/testutil"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func supervisedDispatch(t *testing.T, change string) (principalFixture, *TaskService, db.AgentTaskQueue, func()) {
	t.Helper()
	f, s, p, _ := supervisionFixture(t)
	ctx := t.Context()
	runtime := f.Runtime(t, "single-slot runtime", testutil.Cols{"metadata": testutil.Raw(`'{"execution_slots":1}'::jsonb`)})
	worker := f.Agent(t, "supervised worker", runtime)
	config := DefaultProjectSupervisionConfig()
	config.MaxInFlight, config.BatchSize = 1, 1
	work := testutil.Cols{"project_id": util.UUIDToString(p.ID), "status": "todo", "assignee_type": "agent", "assignee_id": worker}
	var removeGoal func()
	if change == "delivery" {
		config.GoalMode = SupervisionGoalDelivery
		root := f.Issue(t, "required work", testutil.Cols{"kind": "requirement", "project_id": util.UUIDToString(p.ID), "status": "in_progress", "assignee_type": "member", "assignee_id": f.UserID})
		delivery, member, batch := supervisionDelivery(t, f, p, root)
		work["parent_issue_id"] = root
		removeGoal = func() {
			if _, err := delivery.Save(ctx, p, member, SaveProjectDelivery{ID: batch.ID, ExpectedRevision: batch.Revision, Title: batch.Title, DueDate: batch.DueDate, State: "open", Scope: []DeliveryItem{{IssueID: root, Required: false}}, Reason: "Optional delivery"}); err != nil {
				t.Fatal(err)
			}
		}
	}
	if change == "parked" {
		f.Insert(t, "issue_status", testutil.Cols{"workspace_id": f.WorkspaceID, "key": "up_next", "name": "Up next", "category": "unstarted", "color": "#64748b", "parks_agent": false})
		config.ReadyStatuses = []string{"up_next"}
		work["status"] = "up_next"
	}
	if err := s.Save(ctx, p, parseTestUUID(t, f.UserID), true, config, 1); err != nil {
		t.Fatal(err)
	}
	issue := f.Issue(t, "assigned work", work)
	f.Cleanup(t, "DELETE FROM agent_task_queue WHERE issue_id=$1", issue)
	view := supervisionCheck(t, s, p)
	if view.Snapshot.Counts.Executing != 1 {
		t.Fatalf("expected a release: %+v", view)
	}
	task, err := s.Tasks.ClaimTask(ctx, parseTestUUID(t, worker))
	if err != nil || task == nil || task.Status != "dispatched" {
		t.Fatalf("dispatch = %+v %v", task, err)
	}
	revoke := func() {
		switch change {
		case "permission":
			f.Exec(t, "UPDATE member SET role='member' WHERE workspace_id=$1 AND user_id=$2", f.WorkspaceID, f.UserID)
		case "delivery":
			removeGoal()
		case "disabled":
			if err := s.Save(ctx, p, parseTestUUID(t, f.UserID), false, config, view.Revision); err != nil {
				t.Fatal(err)
			}
		case "triage":
			f.Exec(t, "UPDATE issue SET triage_state='pending' WHERE id=$1", issue)
		case "parked":
			f.Exec(t, "UPDATE issue_status SET parks_agent=true WHERE workspace_id=$1 AND key='up_next'", f.WorkspaceID)
		default:
			t.Fatal("unknown change")
		}
	}
	return f, s.Tasks, *task, revoke
}

func TestProjectSupervisionRejectsUnstartedDispatchAfterScopeChange(t *testing.T) {
	for _, tc := range []struct {
		change          string
		legacy, waiting bool
	}{
		{"disabled", true, false}, {"permission", false, false}, {"triage", true, true}, {"parked", false, false}, {"delivery", false, true},
	} {
		t.Run(tc.change, func(t *testing.T) {
			f, s, task, revoke := supervisedDispatch(t, tc.change)
			if tc.waiting {
				f.Exec(t, "UPDATE agent_task_queue SET status='waiting_local_directory' WHERE id=$1", task.ID)
			}
			revoke()
			var started *db.AgentTaskQueue
			var err error
			if tc.legacy {
				started, err = s.StartTask(t.Context(), task.ID)
			} else {
				started, err = s.StartTaskForClaim(t.Context(), db.LockAgentTaskStartClaimParams{ID: task.ID, RuntimeID: task.RuntimeID, DispatchedAt: task.DispatchedAt})
			}
			if started != nil || !errors.Is(err, ErrProjectSupervisionForbidden) || !errors.Is(err, pgx.ErrNoRows) {
				t.Fatalf("stale start = %+v %v", started, err)
			}
			current, err := f.q.GetAgentTask(t.Context(), task.ID)
			if err != nil || current.Status != "cancelled" || current.StartedAt.Valid || current.FailureReason.String != "scope_changed" {
				t.Fatalf("unsettled stale dispatch: %+v %v", current, err)
			}
		})
	}
}

func TestProjectSupervisionKeepsRunningClaimAndIgnoresLateCancellation(t *testing.T) {
	f, s, task, revoke := supervisedDispatch(t, "permission")
	ctx := t.Context()
	claim := db.LockAgentTaskStartClaimParams{ID: task.ID, RuntimeID: task.RuntimeID, DispatchedAt: task.DispatchedAt}
	if err := s.cancelRejectedSupervision(ctx, task.ID, nil); err != nil {
		t.Fatal(err)
	}
	running, err := s.StartTaskForClaim(ctx, claim)
	if err != nil || running == nil || running.Status != "running" {
		t.Fatalf("a valid single-slot start must not reserve twice: %+v %v", running, err)
	}
	revoke()
	if err = s.cancelRejectedSupervision(ctx, task.ID, claimGenerationOf(task)); err != nil {
		t.Fatal(err)
	}
	replay, err := s.StartTaskForClaim(ctx, claim)
	if err != nil || replay == nil || replay.Status != "running" || !replay.StartedAt.Time.Equal(running.StartedAt.Time) {
		t.Fatalf("running replay changed: %+v %v", replay, err)
	}
	if _, err = s.StartTask(ctx, task.ID); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("legacy replay: %v", err)
	}
	current, err := f.q.GetAgentTask(ctx, task.ID)
	if err != nil || current.Status != "running" {
		t.Fatalf("running task interrupted: %v %v", current.Status, err)
	}
}

func TestProjectSupervisionChecksUndeliveredAndStaleRecovery(t *testing.T) {
	for _, path := range []string{"single", "batch", "undelivered"} {
		t.Run(path, func(t *testing.T) {
			f, s, task, revoke := supervisedDispatch(t, "delivery")
			ctx := t.Context()
			ids := []pgtype.UUID{task.RuntimeID}
			if path != "undelivered" {
				f.Exec(t, "UPDATE agent_task_queue SET dispatched_at=now()-interval '2 minutes',prepare_lease_expires_at=NULL WHERE id=$1", task.ID)
			}
			revoke()
			switch path {
			case "single":
				got, err := s.ClaimTaskForRuntime(ctx, task.RuntimeID)
				if err != nil || got != nil {
					t.Fatalf("single recovery = %+v %v", got, err)
				}
			case "batch":
				got, _, err := s.ClaimTasksForRuntimes(ctx, ids, 1)
				if err != nil || len(got) != 0 {
					t.Fatalf("batch recovery = %+v %v", got, err)
				}
			case "undelivered":
				other := f.Agent(t, "manual worker", util.UUIDToString(task.RuntimeID))
				manual := f.Task(t, other, testutil.Cols{"runtime_id": task.RuntimeID, "issue_id": task.IssueID, "status": "dispatched", "dispatched_at": testutil.Raw("now()"), "first_dispatched_at": testutil.Raw("now()")})
				got, _, err := s.ClaimTasksForRuntimesWithRecovery(ctx, ids, 2, &UndeliveredClaimRecovery{RuntimeIDs: ids, HeldTaskIDs: []pgtype.UUID{}})
				if err != nil || len(got) != 1 || util.UUIDToString(got[0].ID) != manual {
					t.Fatalf("manual recovery must remain available: %+v %v", got, err)
				}
			}
			current, err := f.q.GetAgentTask(ctx, task.ID)
			if err != nil || current.Status != "cancelled" || current.StartedAt.Valid {
				t.Fatalf("obsolete recovery was not settled: %+v %v", current, err)
			}
		})
	}
}

func TestProjectSupervisionRedeliveryFencesOlderGeneration(t *testing.T) {
	f, s, task, _ := supervisedDispatch(t, "delivery")
	ctx := t.Context()
	ids := []pgtype.UUID{task.RuntimeID}
	got, _, err := s.ClaimTasksForRuntimesWithRecovery(ctx, ids, 1, &UndeliveredClaimRecovery{RuntimeIDs: ids, HeldTaskIDs: []pgtype.UUID{}})
	if err != nil || len(got) != 1 || got[0].ID != task.ID || !got[0].DispatchedAt.Time.After(task.DispatchedAt.Time) {
		t.Fatalf("valid recovery = %+v %v", got, err)
	}
	if err = s.cancelRejectedSupervision(ctx, task.ID, claimGenerationOf(task)); err != nil {
		t.Fatal(err)
	}
	current, err := f.q.GetAgentTask(ctx, task.ID)
	if err != nil || current.Status != "dispatched" || !current.DispatchedAt.Time.Equal(got[0].DispatchedAt.Time) {
		t.Fatalf("old dispatch cancelled its successor: %+v %v", current, err)
	}
}

func TestProjectSupervisionLeavesTriageAndParkedStatusesToMembers(t *testing.T) {
	f, s, p, _ := supervisionFixture(t)
	ctx := auth.WithTrustedInternalTaskActor(t.Context())
	projectID := util.UUIDToString(p.ID)
	f.Insert(t, "issue_status", testutil.Cols{"workspace_id": f.WorkspaceID, "key": "parked", "name": "Parked", "category": "unstarted", "color": "#64748b", "parks_agent": true})
	config := DefaultProjectSupervisionConfig()
	config.ReadyStatuses = append(config.ReadyStatuses, "parked")
	if err := s.Save(ctx, p, parseTestUUID(t, f.UserID), true, config, 1); err != nil {
		t.Fatal(err)
	}
	worker := f.Agent(t, "proposed worker", f.Runtime(t, "proposed runtime"))
	triage := f.Issue(t, "proposed assignment", testutil.Cols{"project_id": projectID, "status": "todo", "triage_state": "pending", "assignee_type": "agent", "assignee_id": worker})
	f.Cleanup(t, "DELETE FROM agent_task_queue WHERE issue_id=$1", triage)
	parked := f.Issue(t, "intentionally parked", testutil.Cols{"project_id": projectID, "status": "parked"})
	view := supervisionCheck(t, s, p)
	if view.LastTaskID != nil || view.Snapshot.Counts.Paused != 2 || view.Snapshot.Actionable != 0 {
		t.Fatalf("triage or parked work advanced: %+v", view)
	}
	f.Issue(t, "actual coordination", testutil.Cols{"project_id": projectID, "status": "todo"})
	view = supervisionCheck(t, s, p)
	if view.LastTaskID == nil {
		t.Fatal("missing coordinator")
	}
	id := parseTestUUID(t, *view.LastTaskID)
	f.Exec(t, "UPDATE agent_task_queue SET status='running',started_at=now() WHERE id=$1", id)
	for _, raw := range []string{triage, parked} {
		issue, err := f.q.GetIssue(ctx, parseTestUUID(t, raw))
		if err != nil {
			t.Fatal(err)
		}
		_, err = s.Apply(ctx, p, id, view.CheckedVersion, []ProjectSupervisionAction{{Kind: "assign", IssueID: raw, Revision: issue.Revision, AssigneeType: "agent", AssigneeID: worker}})
		if !errors.Is(err, ErrProjectSupervisionConflict) {
			t.Fatalf("forbidden assignment admitted: %v", err)
		}
	}
	manualWorker := f.Agent(t, "explicitly named", f.Runtime(t, "manual runtime"))
	agent, err := f.q.GetAgent(ctx, parseTestUUID(t, manualWorker))
	if err != nil {
		t.Fatal(err)
	}
	manual := f.Task(t, manualWorker, testutil.Cols{"runtime_id": agent.RuntimeID, "issue_id": triage, "originator_user_id": f.UserID, "accountable_user_id": f.UserID})
	claimed, err := s.Tasks.ClaimTask(ctx, agent.ID)
	if err != nil || claimed == nil || util.UUIDToString(claimed.ID) != manual {
		t.Fatalf("manual task refused: %+v %v", claimed, err)
	}
	if started, err := s.Tasks.StartTask(ctx, claimed.ID); err != nil || started == nil || started.Status != "running" {
		t.Fatalf("manual start refused: %+v %v", started, err)
	}
	f.Exec(t, "UPDATE agent_task_queue SET status='completed',completed_at=now() WHERE id=$1", manual)
	f.Exec(t, "UPDATE issue SET triage_state=NULL WHERE id=$1", triage)
	view = supervisionCheck(t, s, p)
	if view.Snapshot.Counts.Executing != 1 || view.Snapshot.Counts.Paused != 1 {
		t.Fatalf("resolved triage failed to release work: %+v", view)
	}
}

func TestProjectSupervisionRetriesContendedStartWithoutCancelling(t *testing.T) {
	f, s, task, _ := supervisedDispatch(t, "permission")
	ctx := t.Context()
	projectID, err := f.q.GetAgentTaskProjectID(ctx, task.ID)
	if err != nil {
		t.Fatal(err)
	}
	tx, err := s.TxStarter.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	locked, err := f.q.WithTx(tx).TryProjectSupervisionLock(ctx, util.UUIDToString(projectID))
	if err != nil || !locked {
		t.Fatalf("project lock: %t %v", locked, err)
	}
	start := func() (*db.AgentTaskQueue, error) {
		return s.StartTaskForClaim(ctx, db.LockAgentTaskStartClaimParams{ID: task.ID, RuntimeID: task.RuntimeID, DispatchedAt: task.DispatchedAt})
	}
	if current, err := start(); current != nil || !errors.Is(err, ErrProjectExecutionCapacity) {
		t.Fatalf("contended start: %+v %v", current, err)
	}
	if err := tx.Rollback(ctx); err != nil {
		t.Fatal(err)
	}
	if current, err := start(); err != nil || current == nil || current.Status != "running" {
		t.Fatalf("retry after the project lock was released: %+v %v", current, err)
	}
}

func TestProjectSupervisionRechecksCoordinatorAtActualStart(t *testing.T) {
	f, supervisor, p, lead := supervisionFixture(t)
	ctx := t.Context()
	f.Issue(t, "needs coordination", testutil.Cols{"project_id": util.UUIDToString(p.ID), "status": "todo"})
	view := supervisionCheck(t, supervisor, p)
	task, err := supervisor.Tasks.ClaimTask(ctx, parseTestUUID(t, lead))
	if err != nil || task == nil || view.LastTaskID == nil || util.UUIDToString(task.ID) != *view.LastTaskID {
		t.Fatalf("missing coordinator: %+v %v", task, err)
	}
	f.Exec(t, "UPDATE project SET lead_type='member',lead_id=$2 WHERE id=$1", p.ID, f.UserID)
	if started, err := supervisor.Tasks.StartTask(ctx, task.ID); started != nil || !errors.Is(err, ErrProjectSupervisionForbidden) {
		t.Fatalf("old lead started: %+v %v", started, err)
	}
	current, err := f.q.GetAgentTask(ctx, task.ID)
	if err != nil || current.Status != "cancelled" || current.StartedAt.Valid {
		t.Fatalf("rejected coordinator was not settled: %+v %v", current, err)
	}
}
