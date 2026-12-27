package service

import (
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/multica-ai/multica/server/internal/testutil"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func TestRankDeliveryWorkDeduplicatesSharedImpactAndRespectsBaselineOrder(t *testing.T) {
	const (
		early  = "0d2d93ca-ff41-4e78-ab58-1c26fca2d123"
		late   = "0d2d93ca-ff41-4e78-ab58-1c26fca2d124"
		child  = "0d2d93ca-ff41-4e78-ab58-1c26fca2d125"
		shared = "0d2d93ca-ff41-4e78-ab58-1c26fca2d126"
		oldest = "0d2d93ca-ff41-4e78-ab58-1c26fca2d127"
		newer  = "0d2d93ca-ff41-4e78-ab58-1c26fca2d128"
	)
	batches := []DeliveryBatch{
		{Current: DeliveryRevision{State: "open", DueDate: "2030-01-01", Scope: []DeliveryItem{{IssueID: early, Required: true}}},
			Risks: []DeliveryRisk{{Kind: "dependency", IssueID: shared, RequirementIDs: []string{early}}}},
		{Current: DeliveryRevision{State: "open", DueDate: "2030-03-01", Scope: []DeliveryItem{{IssueID: late, Required: true}, {IssueID: early, Required: true}}},
			Risks: []DeliveryRisk{{Kind: "dependency", IssueID: shared, RequirementIDs: []string{late, early, "cancelled"}}}},
	}
	rows := []db.ListSupervisionIssuesRow{
		{ID: util.MustParseUUID(oldest)},
		{ID: util.MustParseUUID(late)},
		{ID: util.MustParseUUID(child), ParentIssueID: util.MustParseUUID(early)},
		{ID: util.MustParseUUID(shared)},
		{ID: util.MustParseUUID(newer)},
	}
	goals := newDeliveryGoals(batches, []DeliveryRequirement{{ID: early, Phase: "delivery"}, {ID: late, Phase: "acceptance"}, {ID: "cancelled", Phase: "cancelled"}}, rows)
	snapshot := buildSupervisionSnapshot(rows, DefaultProjectSupervisionConfig(), "SUP", time.Now(), goals)
	want := []string{shared, child, late, oldest, newer}
	for i, id := range want {
		if snapshot.Issues[i].ID != id {
			t.Fatalf("position %d = %s, want %s", i, snapshot.Issues[i].ID, id)
		}
	}
	if snapshot.Issues[0].RequiredDeliveries != 2 || snapshot.Issues[0].DeliveryDueDate != "2030-01-01" || snapshot.AcceptanceWaiting != 1 {
		t.Fatalf("unexpected delivery facts: %+v", snapshot)
	}
}

func TestDeliveryReleaseCapacityKeepsRoomForAcceptance(t *testing.T) {
	cfg := ProjectSupervisionConfig{BatchSize: 4, MaxInFlight: 5}
	for _, tc := range []struct{ reserved, waiting, want int }{{0, 3, 4}, {0, 4, 2}, {4, 8, 1}, {5, 4, 0}} {
		if got := deliveryReleaseCapacity(cfg, tc.reserved, tc.waiting); got != tc.want {
			t.Errorf("reserved %d, waiting %d: got %d, want %d", tc.reserved, tc.waiting, got, tc.want)
		}
	}
}

func TestProjectSupervisionReleasesRequiredWorkFirstUnderAcceptancePressure(t *testing.T) {
	f, owner := newPrincipalFixture(t)
	ctx := t.Context()
	projectID := f.Project(t, "release priority", testutil.Cols{"status": "in_progress"})
	workspace := parseTestUUID(t, f.WorkspaceID)
	actor := parseTestUUID(t, owner)
	project, err := f.q.GetProjectInWorkspace(ctx, db.GetProjectInWorkspaceParams{ID: parseTestUUID(t, projectID), WorkspaceID: workspace})
	if err != nil {
		t.Fatal(err)
	}
	supervisor := &ProjectSupervisionService{Tasks: f.svc.TaskSvc}
	agent := f.Agent(t, "delivery worker", f.Runtime(t, "delivery workers"), testutil.Cols{"max_concurrent_tasks": 10})
	ready := testutil.Cols{"project_id": projectID, "status": "todo", "assignee_type": "agent", "assignee_id": agent}
	unrelated := f.Issue(t, "Urgent unrelated work", testutil.Cols{"project_id": projectID, "status": "todo",
		"assignee_type": "agent", "assignee_id": agent, "priority": "urgent"})
	f.Cleanup(t, "DELETE FROM agent_task_queue WHERE issue_id=$1", unrelated)
	var scope []DeliveryItem
	var requiredWork string
	for index := range 4 {
		root := f.Issue(t, "Required scope", testutil.Cols{"kind": "requirement", "project_id": projectID, "status": "in_progress"})
		f.InsertNoID(t, "requirement", testutil.Cols{"issue_id": root, "workspace_id": f.WorkspaceID,
			"lifecycle_status": "confirmed", "confirmed_revision": 1}, "issue_id=$1", root)
		f.InsertNoID(t, "document_content_version", testutil.Cols{"workspace_id": f.WorkspaceID, "owner_type": "issue",
			"owner_id": root, "revision": 1, "content_type": "text/markdown", "content": "", "actor_type": "member", "actor_id": f.UserID}, "owner_id=$1", root)
		scope = append(scope, DeliveryItem{IssueID: root, Required: true})
		if index == 0 {
			ready["parent_issue_id"] = root
			requiredWork = f.Issue(t, "Required implementation", ready)
			f.Cleanup(t, "DELETE FROM agent_task_queue WHERE issue_id=$1", requiredWork)
		} else {
			f.Issue(t, "Delivered and waiting for acceptance", testutil.Cols{"status": "done", "project_id": projectID, "parent_issue_id": root})
		}
	}
	member, err := f.q.GetMemberByUserAndWorkspace(ctx, db.GetMemberByUserAndWorkspaceParams{
		WorkspaceID: project.WorkspaceID, UserID: parseTestUUID(t, f.UserID),
	})
	if err != nil {
		t.Fatal(err)
	}
	delivery := ProjectDeliveryService{Queries: f.q, TxStarter: supervisor.Tasks.TxStarter}
	f.Cleanup(t, "DELETE FROM project_delivery_revision WHERE project_id=$1", project.ID)
	if _, err := delivery.Save(ctx, project, member, SaveProjectDelivery{
		Title: "Delivery cutoff", DueDate: "2030-01-01", State: "open", Scope: scope,
	}); err != nil {
		t.Fatal(err)
	}
	tx, err := supervisor.Tasks.TxStarter.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	q := f.q.WithTx(tx)
	config := DefaultProjectSupervisionConfig()
	snapshot, err := supervisor.snapshot(ctx, q, project, config, actor)
	if err != nil {
		t.Fatal(err)
	}
	queued, err := supervisor.releaseReady(ctx, q, project, db.ProjectSupervision{ConfiguredBy: actor}, config, snapshot, pgtype.UUID{})
	if err != nil {
		t.Fatal(err)
	}
	if snapshot.AcceptanceWaiting != 3 || len(queued) != 1 || util.UUIDToString(queued[0].IssueID) != requiredWork {
		t.Fatalf("only the required task should use the first slot with an acceptance backlog: %+v", snapshot)
	}
}

func TestDeliveryGoalStatesKeepHumanAcceptanceSeparateFromWork(t *testing.T) {
	const root = "1d2d93ca-ff41-4e78-ab58-1c26fca2d123"
	const other = "1d2d93ca-ff41-4e78-ab58-1c26fca2d124"
	rows := []db.ListSupervisionIssuesRow{
		{ID: util.MustParseUUID(root), Status: "todo"},
		{ID: util.MustParseUUID(other), Status: "todo"},
	}
	config := DefaultProjectSupervisionConfig()
	config.GoalMode = SupervisionGoalDelivery
	for _, tc := range []struct {
		phase, review, state          string
		waiting, requested, remaining int
	}{
		{"accepted", "", "delivery_complete", 0, 0, 0},
		{"cancelled", "", "delivery_blocked", 0, 0, 1},
		{"scope_moved", "", "delivery_blocked", 0, 0, 1},
		{"", "", "delivery_blocked", 0, 0, 1},
		{"acceptance", "", "awaiting_acceptance", 1, 0, 1},
		{"acceptance", "breakdown", "awaiting_acceptance", 1, 0, 1},
		{"acceptance", "acceptance", "awaiting_acceptance", 1, 1, 1},
	} {
		t.Run(tc.phase+"/"+tc.review, func(t *testing.T) {
			open := DeliveryBatch{Current: DeliveryRevision{State: "open", DueDate: "2030-01-01", Scope: []DeliveryItem{{IssueID: root, Required: true}, {IssueID: other}}}}
			closed := DeliveryBatch{Current: DeliveryRevision{State: "closed", Scope: []DeliveryItem{{IssueID: other, Required: true}}}}
			goals := newDeliveryGoals([]DeliveryBatch{open, open, closed}, []DeliveryRequirement{{ID: root, Phase: tc.phase, ReviewID: tc.review, AcceptanceRequested: tc.review == "acceptance"}, {ID: other, Phase: "delivery"}}, rows)
			snapshot := buildSupervisionSnapshot(rows, config, "SUP", time.Now(), goals)
			if snapshot.RequiredTotal != 1 || snapshot.RequiredRemaining != tc.remaining || snapshot.GoalState != tc.state || snapshot.AcceptanceWaiting != tc.waiting || snapshot.AcceptanceRequested != tc.requested || len(snapshot.AcceptanceIssueIDs) != tc.waiting-tc.requested {
				t.Fatalf("unexpected delivery status: %+v", snapshot)
			}
			if snapshot.Actionable != 0 || goals.allows(root) || goals.allows(other) {
				t.Fatalf("unavailable or delivered work became executable: %+v", snapshot)
			}
		})
	}
}

func TestDeliveryGoalFiltersBeforeCountingAndFingerprinting(t *testing.T) {
	const root = "1d2d93ca-ff41-4e78-ab58-1c26fca2d123"
	const child = "1d2d93ca-ff41-4e78-ab58-1c26fca2d124"
	const leaf = "1d2d93ca-ff41-4e78-ab58-1c26fca2d125"
	const blocker = "1d2d93ca-ff41-4e78-ab58-1c26fca2d126"
	const other = "1d2d93ca-ff41-4e78-ab58-1c26fca2d127"
	rows := []db.ListSupervisionIssuesRow{
		{ID: util.MustParseUUID(root), Status: "in_progress"},
		{ID: util.MustParseUUID(child), ParentIssueID: util.MustParseUUID(root), Status: "in_progress"},
		{ID: util.MustParseUUID(leaf), ParentIssueID: util.MustParseUUID(child), Status: "todo"},
		{ID: util.MustParseUUID(blocker), Status: "todo"},
		{ID: util.MustParseUUID(other), Status: "todo"},
	}
	batch := DeliveryBatch{Current: DeliveryRevision{State: "open", DueDate: "2030-01-01", Scope: []DeliveryItem{{IssueID: root, Required: true}, {IssueID: other}}},
		Risks: []DeliveryRisk{{Kind: "dependency", IssueID: blocker, RequirementIDs: []string{root}}, {Kind: "external_dependency", IssueID: other, RequirementIDs: []string{root}}}}
	goals := newDeliveryGoals([]DeliveryBatch{batch}, []DeliveryRequirement{{ID: root, Phase: "delivery"}, {ID: other, Phase: "delivery"}}, rows)
	config := DefaultProjectSupervisionConfig()
	config.GoalMode = SupervisionGoalDelivery
	snap := buildSupervisionSnapshot(rows, config, "SUP", time.Now(), goals)
	if !goals.allows(root) || !goals.allows(leaf) || !goals.allows(blocker) || goals.allows(other) || snap.GoalState != "delivery_active" || snap.Counts.Unassigned != 4 || snap.Actionable != 4 || snap.ExcludedIssues != 1 || len(snap.Issues) != 4 {
		t.Fatalf("wrong goal scope: %+v", snap)
	}
	rows[4].Status = "blocked"
	if next := buildSupervisionSnapshot(rows, config, "SUP", time.Now(), goals); next.Fingerprint != snap.Fingerprint {
		t.Fatal("unrelated work reset the delivery no-progress counter")
	}
	config.GoalMode = SupervisionGoalProject
	if all := buildSupervisionSnapshot(rows, config, "SUP", time.Now(), goals); len(all.Issues) != 5 || all.ExcludedIssues != 0 || all.Counts.Blocked != 1 {
		t.Fatalf("whole-project mode lost work: %+v", all)
	}
}
