package service

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/auth"
	"github.com/multica-ai/multica/server/internal/testutil"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func supervisionGoalFixture(t *testing.T) (principalFixture, *ProjectSupervisionService, db.Project, string) {
	t.Helper()
	f, s, p, lead := supervisionFixture(t)
	config := DefaultProjectSupervisionConfig()
	config.GoalMode = SupervisionGoalDelivery
	if err := s.Save(t.Context(), p, parseTestUUID(t, f.UserID), true, config, 1); err != nil {
		t.Fatal(err)
	}
	return f, s, p, lead
}

func supervisionDelivery(t *testing.T, f principalFixture, p db.Project, root string) (ProjectDeliveryService, db.Member, DeliveryRevision) {
	t.Helper()
	f.InsertNoID(t, "requirement", testutil.Cols{"workspace_id": f.WorkspaceID, "issue_id": root, "lifecycle_status": "confirmed", "confirmed_revision": 1}, "issue_id=$1", root)
	f.InsertNoID(t, "document_content_version", testutil.Cols{"workspace_id": f.WorkspaceID, "owner_type": "issue", "owner_id": root, "revision": 1, "content_type": "text/markdown", "content": "", "actor_type": "member", "actor_id": f.UserID}, "owner_id=$1", root)
	member, err := f.q.GetMemberByUserAndWorkspace(t.Context(), db.GetMemberByUserAndWorkspaceParams{WorkspaceID: p.WorkspaceID, UserID: parseTestUUID(t, f.UserID)})
	if err != nil {
		t.Fatal(err)
	}
	delivery := ProjectDeliveryService{Queries: f.q, TxStarter: f.svc.TaskSvc.TxStarter}
	f.Cleanup(t, "DELETE FROM project_delivery_revision WHERE project_id=$1", p.ID)
	current, err := delivery.Save(t.Context(), p, member, SaveProjectDelivery{
		Title: "Required scope", DueDate: "2030-01-01", State: "open", Scope: []DeliveryItem{{IssueID: root, Required: true}},
	})
	if err != nil {
		t.Fatal(err)
	}
	return delivery, member, current
}

func TestProjectSupervisionDeliveryGoalFencesActionsAndQueuedWork(t *testing.T) {
	f, s, p, _ := supervisionGoalFixture(t)
	ctx := auth.WithTrustedInternalTaskActor(t.Context())
	projectID := util.UUIDToString(p.ID)
	runtime := f.Runtime(t, "goal workers")
	worker := f.Agent(t, "goal worker", runtime)
	unrelated := f.Issue(t, "other assignment", testutil.Cols{"project_id": projectID, "status": "todo"})
	if view := supervisionCheck(t, s, p); view.LastTaskID != nil || view.LastReason != "no_required_delivery" || view.Snapshot.ExcludedIssues != 1 {
		t.Fatalf("empty delivery scope started work: %+v", view)
	}
	root := f.Issue(t, "goal", testutil.Cols{"kind": "requirement", "project_id": projectID, "status": "in_progress"})
	child := f.Issue(t, "required work", testutil.Cols{"project_id": projectID, "parent_issue_id": root, "status": "todo", "assignee_type": "agent", "assignee_id": worker})
	f.Cleanup(t, "DELETE FROM agent_task_queue WHERE issue_id=$1", child)
	delivery, member, batch := supervisionDelivery(t, f, p, root)
	view := supervisionCheck(t, s, p)
	if view.LastTaskID == nil || view.Snapshot.Counts.Executing != 1 || view.Snapshot.RequiredTotal != 1 || view.Snapshot.ExcludedIssues != 1 {
		t.Fatalf("wrong delivery dispatch: %+v", view)
	}
	task := parseTestUUID(t, *view.LastTaskID)
	f.Exec(t, "UPDATE agent_task_queue SET status='running',started_at=now() WHERE id=$1", task)
	assign := func(id string) error {
		current, err := f.q.GetIssue(ctx, parseTestUUID(t, id))
		if err != nil {
			t.Fatal(err)
		}
		_, err = s.Apply(ctx, p, task, view.CheckedVersion, []ProjectSupervisionAction{{Kind: "assign", IssueID: id, Revision: current.Revision, AssigneeType: "agent", AssigneeID: worker}})
		return err
	}
	if err := assign(unrelated); !errors.Is(err, ErrProjectSupervisionForbidden) {
		t.Fatalf("unrelated assignment admitted: %v", err)
	}
	if _, err := delivery.Save(ctx, p, member, SaveProjectDelivery{
		ID: batch.ID, ExpectedRevision: batch.Revision, Title: batch.Title, DueDate: batch.DueDate, State: "open", Scope: []DeliveryItem{{IssueID: root, Required: false}}, Reason: "Make this work optional",
	}); err != nil {
		t.Fatal(err)
	}
	if err := assign(root); !errors.Is(err, ErrProjectSupervisionForbidden) {
		t.Fatalf("removed requirement admitted: %v", err)
	}
	if claimed, err := s.Tasks.ClaimTask(ctx, parseTestUUID(t, worker)); err != nil || claimed != nil {
		t.Fatalf("outdated task dispatched: %+v %v", claimed, err)
	}
	if n := f.Count(t, "SELECT count(*) FROM agent_task_queue WHERE issue_id=$1 AND status='cancelled'", child); n != 1 {
		t.Fatalf("obsolete deliveries cancelled = %d", n)
	}
	manual := f.Task(t, worker, testutil.Cols{"issue_id": unrelated, "runtime_id": runtime, "originator_user_id": f.UserID, "accountable_user_id": f.UserID})
	if claimed, err := s.Tasks.ClaimTask(ctx, parseTestUUID(t, worker)); err != nil || claimed == nil || util.UUIDToString(claimed.ID) != manual {
		t.Fatalf("manual work inhibited by delivery goal: %+v %v", claimed, err)
	}
}

func TestProjectSupervisionAwaitsExistingAcceptanceAndResumesWhenItExpires(t *testing.T) {
	f, s, p, lead := supervisionGoalFixture(t)
	ctx := t.Context()
	projectID := util.UUIDToString(p.ID)
	root := f.Issue(t, "ready for acceptance", testutil.Cols{"kind": "requirement", "project_id": projectID, "status": "in_progress", "assignee_type": "member", "assignee_id": f.UserID})
	child := f.Issue(t, "delivered", testutil.Cols{"project_id": projectID, "parent_issue_id": root, "status": "done"})
	supervisionDelivery(t, f, p, root)
	fingerprint, err := f.q.RequirementDeliveryFingerprint(ctx, db.RequirementDeliveryFingerprintParams{WorkspaceID: p.WorkspaceID, IssueID: parseTestUUID(t, root)})
	if err != nil {
		t.Fatal(err)
	}
	leadAgent, err := f.q.GetAgent(ctx, parseTestUUID(t, lead))
	if err != nil {
		t.Fatal(err)
	}
	source := f.Task(t, lead, testutil.Cols{"issue_id": root, "runtime_id": util.UUIDToString(leadAgent.RuntimeID), "status": "completed"})
	payload, err := json.Marshal(map[string]any{"kind": "confirmation", "requirement_review": map[string]any{"revision": 1, "base_revision": 1, "delivery_fingerprint": fingerprint}})
	if err != nil {
		t.Fatal(err)
	}
	request := f.Insert(t, "human_request", testutil.Cols{"id": testutil.Raw("gen_random_uuid()"), "workspace_id": f.WorkspaceID, "source_task_id": source, "agent_id": lead, "recipient_id": f.UserID, "issue_id": root, "project_id": projectID, "request_key": "requirement-acceptance", "payload": string(payload), "expires_at": time.Now().Add(time.Hour)})
	// Even a newer breakdown card cannot stand in for an acceptance
	// request. It also must not hide the still-valid acceptance above.
	breakdown := f.Insert(t, "human_request", testutil.Cols{"id": testutil.Raw("gen_random_uuid()"), "workspace_id": f.WorkspaceID, "source_task_id": source, "agent_id": lead, "recipient_id": f.UserID, "issue_id": root, "project_id": projectID, "request_key": "requirement-breakdown", "payload": string(payload), "expires_at": time.Now().Add(time.Hour)})
	view := supervisionCheck(t, s, p)
	if view.Snapshot.AcceptanceRequested != 1 || view.Snapshot.AcceptanceWaiting != 1 || view.LastTaskID != nil || view.LastReason != "awaiting_acceptance" {
		t.Fatalf("existing review caused repeat coordination: %+v", view)
	}
	f.Exec(t, "UPDATE human_request SET expires_at=now()-interval '1 hour' WHERE id=$1", request)
	requirements, err := deliveryRequirements(ctx, f.q, p)
	if err != nil || len(requirements) != 1 || requirements[0].ReviewID != breakdown || requirements[0].AcceptanceRequested {
		t.Fatalf("breakdown was mistaken for acceptance: %+v %v", requirements, err)
	}
	view = supervisionCheck(t, s, p)
	if view.LastTaskID == nil || view.Snapshot.AcceptanceRequested != 0 || view.Snapshot.GoalState != "awaiting_acceptance" || len(view.Snapshot.AcceptanceIssueIDs) != 1 || view.Snapshot.AcceptanceIssueIDs[0] != root {
		t.Fatalf("unrequested acceptance was hidden: %+v", view)
	}
	task, err := f.q.GetAgentTask(ctx, parseTestUUID(t, *view.LastTaskID))
	if err != nil {
		t.Fatal(err)
	}
	coord, ok := ProjectCoordination(task)
	if !ok || !strings.Contains(coord.Prompt, root) || !strings.Contains(coord.Prompt, "Only a member can accept") {
		t.Fatalf("missing acceptance guidance: %+v", coord)
	}
	f.Exec(t, "UPDATE human_request SET status='answered', responded_at=now() WHERE id=$1", request)
	view = supervisionCheck(t, s, p)
	if view.Snapshot.GoalState != "delivery_complete" || view.Snapshot.RequiredRemaining != 0 || view.LastReason != "delivery_complete" {
		t.Fatalf("the acceptance receipt was not recognized: %+v", view)
	}
	if n := f.Count(t, "SELECT count(*) FROM agent_task_queue WHERE id=$1 AND status='cancelled'", task.ID); n != 1 {
		t.Fatal("stale acceptance reminder was not cancelled")
	}
	worker := f.Agent(t, "reopen worker", f.Runtime(t, "reopen runtime"))
	f.Cleanup(t, "DELETE FROM agent_task_queue WHERE issue_id=$1", child)
	f.Exec(t, "UPDATE issue SET status='todo',assignee_type='agent',assignee_id=$2,revision=revision+1 WHERE id=$1", child, worker)
	view = supervisionCheck(t, s, p)
	if view.Snapshot.GoalState != "delivery_active" || view.Snapshot.RequiredRemaining != 1 || view.Snapshot.Counts.Executing != 1 || view.Snapshot.AcceptanceWaiting != 0 {
		t.Fatalf("reopened delivery kept the obsolete acceptance: %+v", view)
	}
}

func TestProjectSupervisionActiveLeadKeepsIndependentWorkMoving(t *testing.T) {
	for _, state := range []string{"running", "offline"} {
		t.Run(state, func(t *testing.T) {
			f, s, p, lead := supervisionFixture(t)
			projectID := util.UUIDToString(p.ID)
			f.Issue(t, "requires a lead", testutil.Cols{"project_id": projectID, "status": "todo"})
			first := supervisionCheck(t, s, p)
			if first.LastTaskID == nil {
				t.Fatal("coordinator missing")
			}
			if state == "running" {
				f.Exec(t, "UPDATE agent_task_queue SET status='running',started_at=now() WHERE id=$1", *first.LastTaskID)
			} else {
				f.Exec(t, "UPDATE agent_runtime SET status='offline' WHERE id=(SELECT runtime_id FROM agent WHERE id=$1)", lead)
			}
			worker := f.Agent(t, "independent worker", f.Runtime(t, "independent daemon"))
			issue := f.Issue(t, "ready now", testutil.Cols{"project_id": projectID, "status": "todo", "assignee_type": "agent", "assignee_id": worker})
			f.Cleanup(t, "DELETE FROM agent_task_queue WHERE issue_id=$1", issue)
			for range 2 {
				next := supervisionCheck(t, s, p)
				if next.LastTaskID == nil || *next.LastTaskID != *first.LastTaskID {
					t.Fatalf("duplicate coordinator: %+v", next)
				}
			}
			if n := f.Count(t, "SELECT count(*) FROM agent_task_queue WHERE issue_id=$1", issue); n != 1 {
				t.Fatalf("independent releases = %d", n)
			}
			if claimed, err := s.Tasks.ClaimTask(t.Context(), parseTestUUID(t, worker)); err != nil || claimed == nil || util.UUIDToString(claimed.IssueID) != issue {
				t.Fatalf("valid managed issue refused: %+v %v", claimed, err)
			}
		})
	}
}

func TestProjectSupervisionAdvanceChecksDependenciesAndClosedStages(t *testing.T) {
	f, s, p, _ := supervisionFixture(t)
	ctx := auth.WithTrustedInternalTaskActor(t.Context())
	config := DefaultProjectSupervisionConfig()
	config.AutoAdvance = true
	if err := s.Save(ctx, p, parseTestUUID(t, f.UserID), true, config, 1); err != nil {
		t.Fatal(err)
	}
	projectID := util.UUIDToString(p.ID)
	f.Insert(t, "issue_status", testutil.Cols{"workspace_id": f.WorkspaceID, "key": "custom_closed", "name": "Custom Closed", "category": "closed", "color": "#64748b", "position": 100})
	parent := f.Issue(t, "root", testutil.Cols{"project_id": projectID, "status": "in_progress"})
	first := f.Issue(t, "closed prerequisite", testutil.Cols{"project_id": projectID, "parent_issue_id": parent, "stage": 1, "status": "custom_closed"})
	second := f.Issue(t, "later stage", testutil.Cols{"project_id": projectID, "parent_issue_id": parent, "stage": 2, "status": "backlog"})
	view := supervisionCheck(t, s, p)
	if view.LastTaskID == nil || view.Snapshot.Counts.Blocked != 1 {
		t.Fatalf("closed stage ignored: %+v", view)
	}
	task := parseTestUUID(t, *view.LastTaskID)
	f.Exec(t, "UPDATE agent_task_queue SET status='running',started_at=now() WHERE id=$1", task)
	advance := func() error {
		issue, err := f.q.GetIssue(ctx, parseTestUUID(t, second))
		if err != nil {
			t.Fatal(err)
		}
		_, err = s.Apply(ctx, p, task, view.CheckedVersion, []ProjectSupervisionAction{{Kind: "advance", IssueID: second, Revision: issue.Revision}})
		return err
	}
	if err := advance(); err == nil || !strings.Contains(err.Error(), "require a decision") {
		t.Fatalf("custom closed stage advanced: %v", err)
	}
	f.Exec(t, "UPDATE issue SET status='done' WHERE id=$1", first)
	dependency := f.Issue(t, "outside prerequisite", testutil.Cols{"project_id": projectID, "status": "todo"})
	f.Insert(t, "issue_dependency", testutil.Cols{"issue_id": second, "depends_on_issue_id": dependency, "type": "blocked_by"})
	if err := advance(); !errors.Is(err, ErrProjectSupervisionConflict) {
		t.Fatalf("blocked stage advanced: %v", err)
	}
	if n := f.Count(t, "SELECT count(*) FROM issue WHERE id=$1 AND status='backlog'", second); n != 1 {
		t.Fatal("blocked work left the backlog")
	}
}

func TestProjectSupervisionRevokedPrivateAccessStopsQueuedAndNewWork(t *testing.T) {
	f, s, p, lead := supervisionFixture(t)
	projectID := util.UUIDToString(p.ID)
	worker := f.Agent(t, "worker", f.Runtime(t, "worker runtime"))
	f.Issue(t, "needs coordinator", testutil.Cols{"project_id": projectID, "status": "todo"})
	issue := f.Issue(t, "auto work", testutil.Cols{"project_id": projectID, "status": "todo", "assignee_type": "agent", "assignee_id": worker})
	f.Cleanup(t, "DELETE FROM agent_task_queue WHERE issue_id=$1", issue)
	view := supervisionCheck(t, s, p)
	if view.LastTaskID == nil || view.Snapshot.Counts.Executing != 1 {
		t.Fatalf("initial work missing: %+v", view)
	}
	f.Exec(t, "UPDATE project SET visibility='private' WHERE id=$1", p.ID)
	for _, id := range []string{worker, lead} {
		if claimed, err := s.Tasks.ClaimTask(t.Context(), parseTestUUID(t, id)); err != nil || claimed != nil {
			t.Fatalf("revoked run admitted: %+v %v", claimed, err)
		}
	}
	view = supervisionCheck(t, s, p)
	if view.LastReason != "permission_denied" || view.Snapshot.Counts.Executing != 0 {
		t.Fatalf("inaccessible work requeued: %+v", view)
	}
}

func TestProjectSupervisionRechecksQueuedPolicyAndMemberRole(t *testing.T) {
	for _, change := range []string{"goal", "permission", "disabled"} {
		t.Run(change, func(t *testing.T) {
			f, s, p, _ := supervisionFixture(t)
			worker := f.Agent(t, "worker", f.Runtime(t, "worker runtime"))
			work := testutil.Cols{"project_id": util.UUIDToString(p.ID), "status": "todo", "assignee_type": "agent", "assignee_id": worker}
			if change == "permission" {
				config := DefaultProjectSupervisionConfig()
				config.GoalMode = SupervisionGoalDelivery
				if err := s.Save(t.Context(), p, parseTestUUID(t, f.UserID), true, config, 1); err != nil {
					t.Fatal(err)
				}
				root := f.Issue(t, "required work", testutil.Cols{"kind": "requirement", "project_id": util.UUIDToString(p.ID), "status": "in_progress", "assignee_type": "member", "assignee_id": f.UserID})
				supervisionDelivery(t, f, p, root)
				work["parent_issue_id"] = root
			}
			issue := f.Issue(t, "ordinary ready work", work)
			f.Cleanup(t, "DELETE FROM agent_task_queue WHERE issue_id=$1", issue)
			before := supervisionCheck(t, s, p)
			if before.Snapshot.Counts.Executing != 1 {
				t.Fatalf("issue was not released: %+v", before)
			}
			if change == "permission" {
				f.Exec(t, "UPDATE member SET role='member' WHERE user_id=$1 AND workspace_id=$2", f.UserID, f.WorkspaceID)
			} else {
				config := before.Config
				if change == "goal" {
					config.GoalMode = SupervisionGoalDelivery
				}
				if err := s.Save(t.Context(), p, parseTestUUID(t, f.UserID), change != "disabled", config, before.Revision); err != nil {
					t.Fatal(err)
				}
			}
			if claimed, err := s.Tasks.ClaimTask(t.Context(), parseTestUUID(t, worker)); err != nil || claimed != nil {
				t.Fatalf("old policy dispatched work: %+v %v", claimed, err)
			}
			if n := f.Count(t, "SELECT count(*) FROM agent_task_queue WHERE issue_id=$1 AND status='cancelled'", issue); n != 1 {
				t.Fatalf("retired work count = %d", n)
			}
			if change == "permission" {
				view := supervisionCheck(t, s, p)
				if view.Snapshot.GoalState != "delivery_active" || view.LastReason != "permission_denied" || view.Snapshot.Counts.Executing != 0 {
					t.Fatalf("downgraded authority resumed a delivery: %+v", view)
				}
			}
			if change == "goal" {
				view := supervisionCheck(t, s, p)
				if view.LastReason != "no_required_delivery" || view.Snapshot.Actionable != 0 || view.Snapshot.ExcludedIssues != 1 {
					t.Fatalf("whole-project work leaked into delivery mode: %+v", view)
				}
			}
		})
	}
}

func TestProjectSupervisionDeliveryGoalAdmitsNestedWorkAndProjectPrerequisites(t *testing.T) {
	f, s, p, _ := supervisionGoalFixture(t)
	ctx := auth.WithTrustedInternalTaskActor(t.Context())
	projectID := util.UUIDToString(p.ID)
	root := f.Issue(t, "required", testutil.Cols{"kind": "requirement", "project_id": projectID, "status": "in_progress", "assignee_type": "member", "assignee_id": f.UserID})
	branch := f.Issue(t, "implementation", testutil.Cols{"parent_issue_id": root, "project_id": projectID, "status": "in_progress", "assignee_type": "member", "assignee_id": f.UserID})
	leaf := f.Issue(t, "nested assignment", testutil.Cols{"parent_issue_id": branch, "project_id": projectID, "status": "todo"})
	other := f.Issue(t, "blocked work", testutil.Cols{"parent_issue_id": root, "project_id": projectID, "status": "todo"})
	blocker := f.Issue(t, "real prerequisite", testutil.Cols{"project_id": projectID, "status": "todo"})
	f.Insert(t, "issue_dependency", testutil.Cols{"issue_id": other, "depends_on_issue_id": blocker, "type": "blocked_by"})
	supervisionDelivery(t, f, p, root)
	view := supervisionCheck(t, s, p)
	if view.LastTaskID == nil || view.Snapshot.Counts.Unassigned != 2 || view.Snapshot.Counts.Blocked != 1 {
		t.Fatalf("missing goal actions: %+v", view)
	}
	task := parseTestUUID(t, *view.LastTaskID)
	f.Exec(t, "UPDATE agent_task_queue SET status='running',started_at=now() WHERE id=$1", task)
	var actions []ProjectSupervisionAction
	for _, id := range []string{leaf, blocker} {
		current, err := f.q.GetIssue(ctx, parseTestUUID(t, id))
		if err != nil {
			t.Fatal(err)
		}
		worker := f.Agent(t, "goal worker "+id, f.Runtime(t, "goal runtime "+id))
		f.Cleanup(t, "DELETE FROM agent_task_queue WHERE issue_id=$1", id)
		actions = append(actions, ProjectSupervisionAction{Kind: "assign", IssueID: id, Revision: current.Revision, AssigneeType: "agent", AssigneeID: worker})
	}
	changed, err := s.Apply(ctx, p, task, view.CheckedVersion, actions)
	if err != nil || changed != 4 {
		t.Fatalf("required assignments and releases = %d: %v", changed, err)
	}
	for _, action := range actions {
		claimed, err := s.Tasks.ClaimTask(ctx, parseTestUUID(t, action.AssigneeID))
		if err != nil || claimed == nil || util.UUIDToString(claimed.IssueID) != action.IssueID {
			t.Fatalf("required work failed admission: %+v %v", claimed, err)
		}
	}
}

func TestProjectSupervisionRechecksActionsAgainstLiveIssueEvidence(t *testing.T) {
	for _, kind := range []string{"assign", "review"} {
		t.Run(kind, func(t *testing.T) {
			f, s, p, _ := supervisionFixture(t)
			ctx := auth.WithTrustedInternalTaskActor(t.Context())
			projectID := util.UUIDToString(p.ID)
			f.Issue(t, "coordination trigger", testutil.Cols{"project_id": projectID, "status": "todo"})
			view := supervisionCheck(t, s, p)
			if view.LastTaskID == nil {
				t.Fatal("missing coordinator")
			}
			task := parseTestUUID(t, *view.LastTaskID)
			f.Exec(t, "UPDATE agent_task_queue SET status='running',started_at=now() WHERE id=$1", task)
			runtime := f.Runtime(t, "action worker")
			worker := f.Agent(t, "action worker", runtime)
			cols := testutil.Cols{"project_id": projectID, "status": "todo"}
			if kind == "review" {
				cols["status"], cols["assignee_type"], cols["assignee_id"] = "in_progress", "member", f.UserID
			}
			issue := f.Issue(t, "affected work", cols)
			f.Cleanup(t, "DELETE FROM agent_task_queue WHERE issue_id=$1", issue)
			original, err := f.q.GetIssue(ctx, parseTestUUID(t, issue))
			if err != nil {
				t.Fatal(err)
			}
			apply := func() error {
				_, err := s.Apply(ctx, p, task, view.CheckedVersion, []ProjectSupervisionAction{{Kind: kind, IssueID: issue, Revision: original.Revision, AssigneeType: "agent", AssigneeID: worker}})
				return err
			}
			run := f.Task(t, worker, testutil.Cols{"runtime_id": runtime, "issue_id": issue, "status": "running", "result": testutil.Raw(`'{"summary":"Ready to inspect"}'::jsonb`)})
			if err := apply(); !errors.Is(err, ErrProjectExecutionCapacity) {
				t.Fatalf("accepted active work: %v", err)
			}
			f.Exec(t, "UPDATE agent_task_queue SET status='completed',completed_at=now() WHERE id=$1", run)
			blocker := f.Issue(t, "new prerequisite", testutil.Cols{"project_id": projectID, "status": "todo"})
			f.Insert(t, "issue_dependency", testutil.Cols{"issue_id": issue, "depends_on_issue_id": blocker, "type": "blocked_by"})
			if err := apply(); !errors.Is(err, ErrProjectSupervisionConflict) {
				t.Fatalf("accepted blocked work: %v", err)
			}
			f.Exec(t, "UPDATE issue SET status='done' WHERE id=$1", blocker)
			request := f.Insert(t, "human_request", testutil.Cols{"id": testutil.Raw("gen_random_uuid()"), "workspace_id": f.WorkspaceID, "source_task_id": run, "agent_id": worker, "recipient_id": f.UserID, "issue_id": issue, "project_id": projectID, "request_key": "delivery-check", "payload": testutil.Raw(`'{"kind":"confirmation","title":"Confirm this delivery"}'::jsonb`), "expires_at": time.Now().Add(time.Hour)})
			if err := apply(); !errors.Is(err, ErrProjectSupervisionConflict) {
				t.Fatalf("overrode a member decision: %v", err)
			}
			f.Exec(t, "UPDATE human_request SET status='answered',responded_at=now() WHERE id=$1", request)
			if kind == "review" {
				f.Exec(t, `UPDATE agent_task_queue SET result='{"summary":"   "}'::jsonb WHERE id=$1`, run)
				if err := apply(); err == nil || !strings.Contains(err.Error(), "delivery evidence") {
					t.Fatalf("accepted empty delivery summary: %v", err)
				}
				f.Exec(t, `UPDATE agent_task_queue SET result='{"summary":"Ready to inspect"}'::jsonb WHERE id=$1`, run)
			} else {
				f.Exec(t, "UPDATE agent SET archived_at=now() WHERE id=$1", worker)
				if err := apply(); !errors.Is(err, ErrProjectSupervisionForbidden) {
					t.Fatalf("assigned archived agent: %v", err)
				}
				f.Exec(t, "UPDATE agent SET archived_at=NULL WHERE id=$1", worker)
			}
			unchanged, err := f.q.GetIssue(ctx, original.ID)
			if err != nil || unchanged.Revision != original.Revision || unchanged.Status != original.Status || unchanged.AssigneeID != original.AssigneeID {
				t.Fatalf("a rejected action changed the issue: %+v %v", unchanged, err)
			}
			if err := apply(); err != nil {
				t.Fatalf("eligible action failed: %v", err)
			}
			updated, err := f.q.GetIssue(ctx, original.ID)
			if err != nil {
				t.Fatal(err)
			}
			if kind == "review" && (updated.Status != "in_review" || updated.AssigneeID != original.AssigneeID) {
				t.Fatalf("a review request must preserve the member's final decision: %+v", updated)
			}
			if kind == "assign" && util.UUIDToString(updated.AssigneeID) != worker {
				t.Fatalf("valid assignment was not recorded: %+v", updated)
			}
		})
	}
}
