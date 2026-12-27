package handler

import (
	"net/http"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/multica-ai/multica/server/internal/service"
	"github.com/multica-ai/multica/server/internal/testutil"
)

func TestProjectDeliveryRevisionAndAtomicMove(t *testing.T) {
	seedTestCatalog(t)
	project := dbfx.Project(t, "Delivery batches", testutil.Cols{"lead_type": "member", "lead_id": testUserID})
	dbfx.Cleanup(t, "DELETE FROM project_delivery_revision WHERE project_id=$1", project)
	source := blockerTestIssue(t, map[string]any{"kind": "requirement", "project_id": project, "status": "todo"})
	destination := blockerTestIssue(t, map[string]any{"kind": "requirement", "project_id": project, "status": "todo"})
	path := "/api/projects/" + project + "/delivery"
	request := func(method, url string, body any) *http.Request {
		return withURLParam(newRequest(method, url, body), "id", project)
	}
	create := func(title, due, id string) service.DeliveryRevision {
		t.Helper()
		var out service.DeliveryRevision
		testutil.Call(t, testHandler.SaveProjectDelivery, request("PUT", path, service.SaveProjectDelivery{
			Title: title, DueDate: due, State: "open", Scope: []service.DeliveryItem{{IssueID: id, Required: true}},
		})).Want(http.StatusOK).JSON(&out)
		return out
	}
	a := create("First delivery", "2030-01-10", source.ID)
	b := create("Next delivery", "2030-02-12", destination.ID)
	edit := service.SaveProjectDelivery{ID: a.ID, ExpectedRevision: a.Revision, Title: a.Title,
		DueDate: "2030-01-20", State: "open", Scope: a.Scope}
	testutil.Call(t, testHandler.SaveProjectDelivery, request("PUT", path, edit)).Want(http.StatusBadRequest)
	edit.Reason = "Allow time for review"
	otherUser := dbfx.User(t, "Other delivery editor", uuid.NewString()+"@example.invalid")
	dbfx.Member(t, testWorkspaceID, otherUser, "member")
	unauthorized := request("PUT", path, edit)
	unauthorized.Header.Set("X-User-ID", otherUser)
	testutil.Call(t, testHandler.SaveProjectDelivery, unauthorized).Want(http.StatusForbidden)
	testutil.Call(t, testHandler.SaveProjectDelivery, request("PUT", path, edit)).Want(http.StatusOK)
	testutil.Call(t, testHandler.SaveProjectDelivery, request("PUT", path, edit)).Want(http.StatusConflict)

	move := service.MoveProjectDelivery{FromID: a.ID, ToID: b.ID, IssueID: source.ID,
		FromRevision: a.Revision + 1, ToRevision: b.Revision, Reason: "Move to the next delivery"}
	stale := move
	stale.ToRevision++
	testutil.Call(t, testHandler.MoveProjectDelivery, request("POST", path+"/move", stale)).Want(http.StatusConflict)
	var moved []service.DeliveryRevision
	testutil.Call(t, testHandler.MoveProjectDelivery, request("POST", path+"/move", move)).Want(http.StatusOK).JSON(&moved)
	if len(moved) != 2 || len(moved[0].Scope) != 0 || len(moved[1].Scope) != 2 || moved[0].Revision != 3 || moved[1].Revision != 2 ||
		moved[0].Reason != move.Reason || moved[1].Reason != move.Reason {
		t.Fatalf("expected two audited revisions, got %+v", moved)
	}
	edit = service.SaveProjectDelivery{ID: b.ID, ExpectedRevision: 2, Title: b.Title, DueDate: b.DueDate,
		State: "closed", Scope: moved[1].Scope, Reason: "Complete batch"}
	testutil.Call(t, testHandler.SaveProjectDelivery, request("PUT", path, edit)).Want(http.StatusConflict)

	var view service.ProjectDeliveryView
	testutil.Call(t, testHandler.GetProjectDelivery, request("GET", path, nil)).Want(http.StatusOK).JSON(&view)
	if view.WorkspaceID != testWorkspaceID || view.ProjectID != project || len(view.Requirements) != 2 {
		t.Fatalf("expected the two requirements in the requested project and workspace, got %+v", view)
	}
	for _, requirement := range view.Requirements {
		if requirement.ChildCount == nil || *requirement.ChildCount != 0 {
			t.Fatalf("visible empty requirement must expose a zero child count, got %+v", requirement)
		}
	}
	if len(view.Batches) != 2 || view.Batches[0].Baseline.DueDate != a.DueDate ||
		len(view.Batches[0].Baseline.Scope) != 1 || len(view.Batches[1].Risks) != 2 {
		t.Fatalf("expected independent baseline and live review risks, got %+v", view)
	}
	edit = service.SaveProjectDelivery{ID: a.ID, ExpectedRevision: 3, Title: a.Title, DueDate: "2030-01-20",
		State: "closed", Scope: []service.DeliveryItem{}, Reason: "All items were moved"}
	testutil.Call(t, testHandler.SaveProjectDelivery, request("PUT", path, edit)).Want(http.StatusOK)

	otherProject := dbfx.Project(t, "Moved scope", testutil.Cols{"visibility": "private"})
	dbfx.Exec(t, "UPDATE issue SET project_id=$1 WHERE id IN ($2,$3)", otherProject, source.ID, destination.ID)
	historyPath := path + "/" + b.ID + "/history"
	historyRequest := request("GET", historyPath, nil)
	chi.RouteContext(historyRequest.Context()).URLParams.Add("batchId", b.ID)
	var history service.DeliveryHistory
	testutil.Call(t, testHandler.ListProjectDeliveryHistory, historyRequest).Want(http.StatusOK).JSON(&history)
	if len(history.Revisions) != 2 || len(history.Revisions[0].Scope) != 2 {
		t.Fatalf("expected both committed scope items in history: %+v", history)
	}
	identifiers := map[string]bool{}
	for _, item := range history.Revisions[0].Scope {
		identifiers[item.Identifier] = true
	}
	if !identifiers[source.Identifier] || !identifiers[destination.Identifier] {
		t.Fatalf("historical scope lost its published issue identifiers: %+v", history.Revisions[0].Scope)
	}
}

func TestWorkflowHandoffReceiptOnOrdinaryTransition(t *testing.T) {
	seedTestCatalog(t)
	project := deliveryProject(t, "Workflow receipt", seededReadyAgentID(t))
	setColumnHandoff(t, project, "in_review", map[string]any{"handler": map[string]any{"type": "member", "id": testUserID}}).Want(http.StatusOK)
	issue := dbfx.Issue(t, "Manual pickup", testutil.Cols{"project_id": project, "status": "in_progress"})
	path := "/api/issues/" + issue + "/workflow-handoff/receipt"
	request := func(method string, body any) *http.Request {
		return withURLParam(newRequest(method, path, body), "id", issue)
	}
	updateIssueForTest(t, issue, map[string]any{"status": "in_review"}).Want(http.StatusOK)
	var handoff service.IssueWorkflowHandoff
	testutil.Call(t, testHandler.GetIssueWorkflowHandoff, request("GET", nil)).Want(http.StatusOK).JSON(&handoff)
	if handoff.State != "sent" || !handoff.CanAccept {
		t.Fatalf("receiving member needed a pickup action, got %+v", handoff)
	}
	testutil.Call(t, testHandler.AcceptIssueWorkflowHandoff, request("POST", map[string]string{"id": uuid.NewString()})).Want(http.StatusConflict)
	testutil.Call(t, testHandler.AcceptIssueWorkflowHandoff, request("POST", map[string]string{"id": handoff.ID})).Want(http.StatusOK).JSON(&handoff)
	if handoff.State != "accepted" || handoff.CanAccept {
		t.Fatalf("expected accepted receipt, got %+v", handoff)
	}
	updateIssueForTest(t, issue, map[string]any{"status": "done"}).Want(http.StatusOK)
	var current *service.IssueWorkflowHandoff
	testutil.Call(t, testHandler.GetIssueWorkflowHandoff, request("GET", nil)).Want(http.StatusOK).JSON(&current)
	if current != nil {
		t.Fatalf("previous step's receipt was retained: %+v", current)
	}
}

func TestWorkflowHandoffReceiptFollowsCoalescedRun(t *testing.T) {
	seedTestCatalog(t)
	agent := seededReadyAgentID(t)
	project := deliveryProject(t, "Coalesced handoff", agent)
	issue := dbfx.Issue(t, "Accept existing queued work", testutil.Cols{"project_id": project, "status": "todo"})
	run := dbfx.Task(t, agent, testutil.Cols{"issue_id": issue, "runtime_id": handlerTestRuntimeID(t), "status": "queued"})
	updateIssueForTest(t, issue, map[string]any{"status": "in_progress"}).Want(http.StatusOK)
	path := "/api/issues/" + issue + "/workflow-handoff/receipt"
	read := func() service.IssueWorkflowHandoff {
		t.Helper()
		var receipt service.IssueWorkflowHandoff
		req := withURLParam(newRequest("GET", path, nil), "id", issue)
		testutil.Call(t, testHandler.GetIssueWorkflowHandoff, req).Want(http.StatusOK).JSON(&receipt)
		return receipt
	}
	if sent := read(); sent.State != "sent" || sent.CurrentRunID != run {
		t.Fatalf("queued run was not linked to the receipt: %+v", sent)
	}
	dbfx.Exec(t, "UPDATE agent_task_queue SET status='running', started_at=now() WHERE id=$1", run)
	if accepted := read(); accepted.State != "accepted" || accepted.CurrentRunID != run {
		t.Fatalf("pickup did not follow the same run: %+v", accepted)
	}
}

func TestProjectDeliveryDraftRevisionRequiresReviewBeforeAcceptance(t *testing.T) {
	seedTestCatalog(t)
	project := dbfx.Project(t, "Draft delivery")
	dbfx.Cleanup(t, "DELETE FROM project_delivery_revision WHERE project_id=$1", project)
	req := blockerTestIssue(t, map[string]any{"project_id": project, "kind": "requirement", "description": "Approved requirements"})
	confirmRequirementFixture(t, req.ID, "Approved requirements")
	blockerTestIssue(t, map[string]any{"project_id": project, "parent_issue_id": req.ID, "status": "done"})
	path := "/api/projects/" + project + "/delivery"
	batch := service.SaveProjectDelivery{Title: "Draft is pending", State: "open", DueDate: "2030-01-10",
		Scope: []service.DeliveryItem{{IssueID: req.ID, Required: true}}}
	testutil.Call(t, testHandler.SaveProjectDelivery, withURLParam(newRequest("PUT", path, batch), "id", project)).Want(http.StatusOK)
	updateIssueForTest(t, req.ID, map[string]any{"description": "Proposed change"}).Want(http.StatusOK)
	var view service.ProjectDeliveryView
	testutil.Call(t, testHandler.GetProjectDelivery, withURLParam(newRequest("GET", path, nil), "id", project)).Want(http.StatusOK).JSON(&view)
	if len(view.Batches) != 1 || len(view.Batches[0].Risks) != 1 ||
		view.Batches[0].Risks[0].Kind != "change_review" || view.AcceptanceWaiting != 0 {
		t.Fatalf("draft must wait for change review instead of acceptance: %+v", view)
	}
}

func TestProjectDeliveryShowsLegacyBlockerAndMasksMovedChild(t *testing.T) {
	seedTestCatalog(t)
	project := dbfx.Project(t, "Delivery dependencies")
	privateProject := dbfx.Project(t, "Other project's internal title", testutil.Cols{"visibility": "private"})
	dbfx.Cleanup(t, "DELETE FROM project_delivery_revision WHERE project_id=$1", project)
	req := blockerTestIssue(t, map[string]any{"project_id": project, "kind": "requirement", "description": "Approved scope"})
	confirmRequirementFixture(t, req.ID, "Approved scope")
	dbfx.Issue(t, "Other project's internal task", testutil.Cols{
		"project_id": privateProject, "parent_issue_id": req.ID, "status": "done",
	})
	blocker := dbfx.Issue(t, "Legacy blocker", testutil.Cols{"project_id": project, "status": "todo"})
	dbfx.Insert(t, "issue_dependency", testutil.Cols{"issue_id": req.ID, "depends_on_issue_id": blocker, "type": "blocked_by"})
	path := "/api/projects/" + project + "/delivery"
	batch := service.SaveProjectDelivery{Title: "Cross-project delivery", State: "open", DueDate: "2030-01-10",
		Scope: []service.DeliveryItem{{IssueID: req.ID, Required: true}}}
	testutil.Call(t, testHandler.SaveProjectDelivery, withURLParam(newRequest("PUT", path, batch), "id", project)).Want(http.StatusOK)
	var view service.ProjectDeliveryView
	testutil.Call(t, testHandler.GetProjectDelivery, withURLParam(newRequest("GET", path, nil), "id", project)).Want(http.StatusOK).JSON(&view)
	if len(view.Batches) != 1 || view.AcceptanceWaiting != 0 {
		t.Fatalf("moved delivery cannot await acceptance: %+v", view)
	}
	if len(view.Requirements) != 1 || view.Requirements[0].ID != req.ID || view.Requirements[0].ChildCount != nil {
		t.Fatalf("the visible requirement must not expose an out-of-scope child count: %+v", view.Requirements)
	}
	batchRisks := view.Batches[0].Risks
	if len(batchRisks) != 2 || batchRisks[0].Kind != "scope_moved" || batchRisks[0].IssueID != req.ID ||
		batchRisks[1].Kind != "dependency" || batchRisks[1].IssueID != blocker {
		t.Fatalf("expected a scope risk on the visible requirement and its legacy blocker: %+v", batchRisks)
	}
}

func TestWorkflowHandoffUnavailableKeepsPreviousWorkWithoutShowingOldAssigneeRun(t *testing.T) {
	seedTestCatalog(t)
	priorAgent := seededReadyAgentID(t)
	runtime := handlerTestRuntimeID(t)
	retired := dbfx.Agent(t, "Unavailable delivery reviewer", runtime)
	project := deliveryProject(t, "Unavailable target retains context", priorAgent)
	setColumnHandoff(t, project, "in_review", handToAgent(retired, "Review delivery")).Want(http.StatusOK)
	dbfx.Exec(t, "UPDATE agent SET archived_at=now() WHERE id=$1", retired)
	issue := dbfx.Issue(t, "Workbench with prior artifacts", testutil.Cols{
		"project_id": project, "status": "in_progress", "assignee_type": "agent", "assignee_id": priorAgent,
	})
	done := dbfx.Task(t, priorAgent, testutil.Cols{"issue_id": issue, "runtime_id": runtime, "status": "completed",
		"completed_at": testutil.Raw("now() - interval '1 minute'")})
	updateIssueForTest(t, issue, map[string]any{"status": "in_review"}).Want(http.StatusOK)
	dbfx.Task(t, priorAgent, testutil.Cols{"issue_id": issue, "runtime_id": runtime, "status": "queued"})
	path := "/api/issues/" + issue + "/workflow-handoff/receipt"
	var receipt service.IssueWorkflowHandoff
	testutil.Call(t, testHandler.GetIssueWorkflowHandoff, withURLParam(newRequest("GET", path, nil), "id", issue)).Want(http.StatusOK).JSON(&receipt)
	if receipt.State != "unavailable" || receipt.AssigneeID != retired || receipt.CurrentRunID != "" || receipt.PreviousRunID != done {
		t.Fatalf("unavailable handler must point only to previous saved work: %+v", receipt)
	}
}
