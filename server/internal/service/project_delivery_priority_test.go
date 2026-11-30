package service

import (
	"testing"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/multica-ai/multica/server/internal/testutil"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func TestRankDeliveryWorkDeduplicatesSharedImpactAndRespectsBaselineOrder(t *testing.T) {
	const (
		early = "0d2d93ca-ff41-4e78-ab58-1c26fca2d123"
		late  = "0d2d93ca-ff41-4e78-ab58-1c26fca2d124"
		child = "0d2d93ca-ff41-4e78-ab58-1c26fca2d125"
	)
	batches := []DeliveryBatch{
		{Current: DeliveryRevision{State: "open", DueDate: "2030-01-01", Scope: []DeliveryItem{{IssueID: early, Required: true}}},
			Risks: []DeliveryRisk{{Kind: "dependency", IssueID: "shared", RequirementIDs: []string{early}}}},
		{Current: DeliveryRevision{State: "open", DueDate: "2030-03-01", Scope: []DeliveryItem{{IssueID: late, Required: true}, {IssueID: early, Required: true}}},
			Risks: []DeliveryRisk{{Kind: "dependency", IssueID: "shared", RequirementIDs: []string{late, early, "cancelled"}}}},
	}
	rows := []db.ListSupervisionIssuesRow{{ID: util.MustParseUUID(child), ParentIssueID: util.MustParseUUID(early)}}
	snapshot := ProjectSupervisionSnapshot{Issues: []SupervisionIssue{{ID: "oldest"}, {ID: late}, {ID: child}, {ID: "shared"}, {ID: "newer"}}}
	rankDeliveryWork(batches, []DeliveryRequirement{{ID: early, Phase: "delivery"}, {ID: late, Phase: "acceptance"}, {ID: "cancelled", Phase: "cancelled"}}, rows, &snapshot)
	want := []string{"shared", child, late, "oldest", "newer"}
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
