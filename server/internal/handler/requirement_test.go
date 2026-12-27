package handler

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/multica-ai/multica/server/internal/auth"
	"github.com/multica-ai/multica/server/internal/service"
	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// TestRequirementLifecycle exercises the requirement dimension end to end: a
// kind=requirement issue carries a 1:1 requirement row (created with the issue),
// which starts pending_confirm, is confirmed by pinning the document revision,
// and preserves that baseline when the document is edited after confirmation.
func TestRequirementLifecycle(t *testing.T) {
	issueID := dbfx.Issue(t, "requirement document", testutil.Cols{
		"kind":   "requirement",
		"status": "todo",
	})
	dbfx.Cleanup(t, "DELETE FROM requirement WHERE issue_id=$1", issueID)
	if _, err := testHandler.Queries.CreateRequirement(context.Background(), db.CreateRequirementParams{
		WorkspaceID:       parseUUID(testWorkspaceID),
		IssueID:           parseUUID(issueID),
		LifecycleStatus:   "pending_confirm",
		UnconfirmedChange: false,
	}); err != nil {
		t.Fatalf("create requirement: %v", err)
	}

	lifecycle := func() RequirementResponse {
		req := withURLParam(newRequest("GET", "/api/issues/"+issueID+"/requirement", nil), "id", issueID)
		var out RequirementResponse
		testutil.Call(t, testHandler.GetRequirement, req).Want(http.StatusOK).JSON(&out)
		return out
	}

	if r := lifecycle(); r.LifecycleStatus != "pending_confirm" {
		t.Fatalf("initial lifecycle = %q, want pending_confirm", r.LifecycleStatus)
	}

	ctx := context.Background()
	issue, err := testHandler.Queries.GetIssueInWorkspace(ctx, db.GetIssueInWorkspaceParams{
		ID: parseUUID(issueID), WorkspaceID: parseUUID(testWorkspaceID),
	})
	if err != nil {
		t.Fatal(err)
	}
	confirmRequirementFixture(t, issueID, issue.Description.String)
	if r := lifecycle(); r.LifecycleStatus != "confirmed" || r.ConfirmedRevision != 1 || r.UnconfirmedChange {
		t.Fatalf("after confirm = %+v, want confirmed@1", r)
	}

	edit := withURLParam(newRequest("PATCH", "/api/issues/"+issueID, map[string]any{"description": "New draft"}), "id", issueID)
	testutil.Call(t, testHandler.UpdateIssue, edit).Want(http.StatusOK)
	if r := lifecycle(); r.LifecycleStatus != "confirmed" || !r.UnconfirmedChange || r.ConfirmedRevision != 1 {
		t.Fatalf("after doc edit = %+v, want confirmed baseline and unconfirmed draft", r)
	}
}

func TestRequirementSubIssueCreationRequiresConfirmation(t *testing.T) {
	ctx := context.Background()
	requirementID := dbfx.Issue(t, "gated requirement", testutil.Cols{"kind": "requirement", "status": "todo"})
	if _, err := testHandler.Queries.CreateRequirement(ctx, db.CreateRequirementParams{
		WorkspaceID: parseUUID(testWorkspaceID), IssueID: parseUUID(requirementID),
		LifecycleStatus: "pending_confirm", UnconfirmedChange: false,
	}); err != nil {
		t.Fatalf("create requirement: %v", err)
	}
	create := func(title string) error {
		_, err := testHandler.IssueService.Create(ctx, service.IssueCreateParams{
			WorkspaceID: parseUUID(testWorkspaceID), Title: title, Status: "todo", Priority: "none",
			CreatorType: "member", CreatorID: parseUUID(testUserID), ParentIssueID: parseUUID(requirementID),
		}, service.IssueCreateOpts{})
		return err
	}
	if err := create("blocked before confirmation"); !errors.Is(err, service.ErrRequirementNotConfirmed) {
		t.Fatalf("pending requirement create error = %v, want ErrRequirementNotConfirmed", err)
	}
	nestedParent := dbfx.Issue(t, "existing nested parent", testutil.Cols{"parent_issue_id": requirementID, "status": "todo"})
	_, nestedErr := testHandler.IssueService.Create(ctx, service.IssueCreateParams{
		WorkspaceID: parseUUID(testWorkspaceID), Title: "nested bypass", Status: "todo", Priority: "none",
		CreatorType: "member", CreatorID: parseUUID(testUserID), ParentIssueID: parseUUID(nestedParent),
	}, service.IssueCreateOpts{})
	if !errors.Is(nestedErr, service.ErrRequirementNotConfirmed) {
		t.Fatalf("nested pending requirement create error = %v, want ErrRequirementNotConfirmed", nestedErr)
	}
	movable := dbfx.Issue(t, "move under pending requirement", testutil.Cols{"status": "todo"})
	moveReq := withURLParam(newRequest("PATCH", "/api/issues/"+movable, map[string]any{"parent_issue_id": requirementID}), "id", movable)
	testutil.Call(t, testHandler.UpdateIssue, moveReq).Want(http.StatusConflict)
	confirmRequirementFixture(t, requirementID, "Approved requirements")
	edit := withURLParam(newRequest("PATCH", "/api/issues/"+requirementID, map[string]any{"description": "New draft"}), "id", requirementID)
	testutil.Call(t, testHandler.UpdateIssue, edit).Want(http.StatusOK)
	if err := create("allowed against the approved baseline"); err != nil {
		t.Fatalf("confirmed requirement with draft create: %v", err)
	}
}

// TestGetRequirement404ForTask verifies the requirement endpoint only answers for
// a kind=requirement issue; a task issue has no requirement row.
func TestGetRequirement404ForTask(t *testing.T) {
	issueID := dbfx.Issue(t, "ordinary task", testutil.Cols{
		"kind":   "task",
		"status": "todo",
	})
	req := withURLParam(newRequest("GET", "/api/issues/"+issueID+"/requirement", nil), "id", issueID)
	testutil.Call(t, testHandler.GetRequirement, req).Want(http.StatusNotFound)
}

func confirmRequirementFixture(t *testing.T, id, content string) {
	t.Helper()
	ctx := context.Background()
	issueID, workspaceID := parseUUID(id), parseUUID(testWorkspaceID)
	if _, err := testHandler.Queries.InsertDocumentContentVersion(ctx, db.InsertDocumentContentVersionParams{
		WorkspaceID: workspaceID, OwnerType: "issue", OwnerID: issueID, Revision: 1,
		ContentType: "text/markdown", Content: pgtype.Text{String: content, Valid: true},
		ActorType: "member", ActorID: parseUUID(testUserID), Merged: true,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := testHandler.Queries.ConfirmRequirement(ctx, db.ConfirmRequirementParams{
		WorkspaceID: workspaceID, IssueID: issueID, ConfirmedBy: parseUUID(testUserID),
		ConfirmedRevision: pgtype.Int8{Int64: 1, Valid: true},
	}); err != nil {
		t.Fatal(err)
	}
}

func TestRequirementReviewBindsDocumentAndAppliesOnlySelectedDelivery(t *testing.T) {
	ctx := t.Context()
	issueID := dbfx.Issue(t, "Review requirement", testutil.Cols{"kind": "requirement", "status": "todo", "description": "Initial draft"})
	workspaceID := parseUUID(testWorkspaceID)
	if _, err := testHandler.Queries.CreateRequirement(ctx, db.CreateRequirementParams{
		WorkspaceID: workspaceID, IssueID: parseUUID(issueID), LifecycleStatus: "pending_confirm",
	}); err != nil {
		t.Fatal(err)
	}
	agent := dbfx.Agent(t, "Requirement reviewer", testRuntimeID)
	startReview := func() db.AgentTaskQueue {
		t.Helper()
		sourceID := dbfx.Task(t, agent, testutil.Cols{
			"issue_id": issueID, "runtime_id": testRuntimeID, "status": "running",
			"originator_user_id": testUserID, "accountable_user_id": testUserID,
		})
		dbfx.Cleanup(t, "DELETE FROM human_request WHERE source_task_id=$1", sourceID)
		source, err := testHandler.Queries.GetAgentTask(ctx, parseUUID(sourceID))
		if err != nil {
			t.Fatal(err)
		}
		return source
	}
	dbfx.Cleanup(t, "DELETE FROM document_content_version WHERE owner_id=$1", issueID)
	source := startReview()
	deliver := func(input service.HumanRequestInput) (db.HumanRequest, error) {
		return testHandler.TaskService.CreateHumanRequest(auth.WithTrustedInternalTaskActor(ctx), source, workspaceID, input)
	}
	respond := func(card db.HumanRequest, decision, answer string, status int) {
		req := withURLParam(newRequest("POST", "/", service.HumanRequestAnswer{
			Revision: card.Revision, Decision: decision, Answer: answer,
		}), "requestId", uuidToString(card.ID))
		testutil.Call(t, testHandler.RespondHumanRequest, req).Want(status)
	}
	edit := func(content string) {
		req := withURLParam(newRequest("PATCH", "/api/issues/"+issueID, map[string]any{"description": content}), "id", issueID)
		testutil.Call(t, testHandler.UpdateIssue, req).Want(http.StatusOK)
	}
	lifecycle := func() RequirementResponse {
		req := withURLParam(newRequest("GET", "/api/issues/"+issueID+"/requirement", nil), "id", issueID)
		var result RequirementResponse
		testutil.Call(t, testHandler.GetRequirement, req).Want(http.StatusOK).JSON(&result)
		return result
	}
	confirm := service.HumanRequestInput{
		Key: service.RequirementConfirmKey, Kind: "confirmation", Title: "Confirm delivery scope",
		ActionLabel: "Confirm requirement", Next: "Create delivery tasks after confirming",
	}
	oldCard, err := deliver(confirm)
	if err != nil {
		t.Fatal(err)
	}
	edit("Reviewed draft")
	respond(oldCard, "approve", "", http.StatusConflict)
	if result := lifecycle(); result.ConfirmedRevision != 0 || result.ActiveReview != nil {
		t.Fatalf("stale card advanced the review: %+v", result)
	}
	source = startReview()
	currentCard, err := deliver(confirm)
	if err != nil {
		t.Fatal(err)
	}
	if result := lifecycle(); result.ActiveReview == nil || result.ActiveReview.ID != uuidToString(currentCard.ID) || currentCard.ID == oldCard.ID {
		t.Fatalf("review did not update to the submitted draft: %+v", result)
	}
	respond(currentCard, "approve", "", http.StatusOK)
	approved := lifecycle()

	affected := dbfx.Issue(t, "Affected task", testutil.Cols{"parent_issue_id": issueID, "status": "in_progress"})
	unaffected := dbfx.Issue(t, "Unchanged task", testutil.Cols{"parent_issue_id": issueID, "status": "in_progress"})
	active := dbfx.Task(t, agent, testutil.Cols{"issue_id": affected, "runtime_id": testRuntimeID, "status": "running"})
	edit("Changed requirements")
	change := service.HumanRequestInput{
		Key: service.RequirementChangeReviewKey, Kind: "choice", Title: "Review change",
		ActionLabel: "Apply changes", Next: "Continue delivery",
		Choices: []service.HumanRequestChoice{{ID: "keep", Label: "Keep"}, {ID: "redo", Label: "Reopen"}},
	}
	if _, err := deliver(change); !errors.Is(err, service.ErrHumanRequestInput) {
		t.Fatalf("ambiguous scope was accepted: %v", err)
	}
	change.AffectedScope, change.AffectedIssueIDs = "selected", []string{affected}
	card, err := deliver(change)
	if err != nil {
		t.Fatal(err)
	}
	for _, update := range []string{
		"UPDATE issue SET description='Updated delivery', description_revision=description_revision+1 WHERE id=$1",
		"UPDATE issue SET assignee_type='member', assignee_id=creator_id WHERE id=$1",
		"UPDATE issue SET acceptance_criteria='[{\"label\":\"Updated criterion\"}]' WHERE id=$1",
	} {
		dbfx.Exec(t, update, affected)
		if result := lifecycle(); result.ActiveReview != nil {
			t.Fatalf("stale target remained actionable: %+v", result)
		}
		respond(card, "choice", "redo", http.StatusConflict)
		if n := dbfx.Count(t, "SELECT count(*) FROM agent_task_queue WHERE id=$1 AND status='running'", active); n != 1 {
			t.Fatal("stale review cancelled the current run")
		}
		card, err = deliver(change)
		if err != nil {
			t.Fatal(err)
		}
	}
	dbfx.Exec(t, "UPDATE issue SET description_revision=description_revision+1 WHERE id=$1", unaffected)
	if result := lifecycle(); result.ActiveReview == nil || result.ActiveReview.ID != uuidToString(card.ID) {
		t.Fatalf("unselected task invalidated change review: %+v", result)
	}
	respond(card, "choice", "redo", http.StatusOK)
	respond(card, "choice", "redo", http.StatusOK)
	for id, want := range map[string]string{affected: "todo", unaffected: "in_progress"} {
		child, err := testHandler.Queries.GetIssueInWorkspace(ctx, db.GetIssueInWorkspaceParams{ID: parseUUID(id), WorkspaceID: workspaceID})
		if err != nil || child.Status != want {
			t.Fatalf("delivery task %s status = %q, want %q, err %v", id, child.Status, want, err)
		}
	}
	task, err := testHandler.Queries.GetAgentTask(ctx, parseUUID(active))
	if err != nil || task.Status != "cancelled" {
		t.Fatalf("affected run status = %q, err %v", task.Status, err)
	}
	if result := lifecycle(); result.ConfirmedRevision <= approved.ConfirmedRevision || result.UnconfirmedChange {
		t.Fatalf("approved change did not advance the baseline: %+v", result)
	}

	accept := service.HumanRequestInput{
		Key: service.RequirementAcceptanceKey, Kind: "confirmation", Title: "Accept the delivery",
		ActionLabel: "Accept", Next: "Record acceptance against the approved requirement",
		AcceptanceChecks: []service.RequirementAcceptanceCheck{
			{Label: "Interface behavior", Evidence: "Verified by endpoint test", IssueIDs: []string{affected}},
			{Label: "Other delivery", Evidence: "Verified by inspection", IssueIDs: []string{unaffected}},
		},
	}
	if _, err := deliver(accept); !errors.Is(err, service.ErrHumanRequestConflict) {
		t.Fatalf("unfinished delivery was accepted for review: %v", err)
	}
	dbfx.Exec(t, "UPDATE issue SET status='done' WHERE id IN ($1, $2)", affected, unaffected)
	nested := dbfx.Issue(t, "Nested delivery", testutil.Cols{"parent_issue_id": affected, "status": "done"})
	leaf := dbfx.Issue(t, "Pending verification", testutil.Cols{"parent_issue_id": nested, "status": "todo"})
	if _, err := deliver(accept); !errors.Is(err, service.ErrHumanRequestConflict) {
		t.Fatalf("unfinished descendant was accepted for review: %v", err)
	}
	dbfx.Exec(t, "UPDATE issue SET status='done' WHERE id=$1", leaf)
	older := dbfx.Task(t, agent, testutil.Cols{"issue_id": leaf, "runtime_id": testRuntimeID, "status": "completed", "created_at": testutil.Raw("now() - interval '1 day'")})
	dbfx.Task(t, agent, testutil.Cols{"issue_id": leaf, "runtime_id": testRuntimeID, "status": "completed"})
	stale, err := deliver(accept)
	if err != nil {
		t.Fatal(err)
	}
	for _, status := range []string{"deferred", "queued", "dispatched", "waiting_local_directory", "running"} {
		dbfx.Exec(t, "UPDATE agent_task_queue SET status=$2 WHERE id=$1", older, status)
		if result := lifecycle(); result.DeliveryReady || result.ActiveReview != nil {
			t.Fatalf("latest completed run masked a %s run: %+v", status, result)
		}
	}
	respond(stale, "approve", "", http.StatusConflict)
	if _, err := deliver(accept); !errors.Is(err, service.ErrHumanRequestConflict) {
		t.Fatalf("active descendant was accepted for review: %v", err)
	}
	dbfx.Exec(t, "UPDATE agent_task_queue SET status='completed' WHERE id=$1", older)
	acceptance, err := deliver(accept)
	if err != nil {
		t.Fatal(err)
	}
	source = startReview()
	competing, err := deliver(accept)
	if err != nil {
		t.Fatal(err)
	}
	respond(acceptance, "approve", "", http.StatusOK)
	respond(acceptance, "approve", "", http.StatusOK)
	respond(competing, "approve", "", http.StatusConflict)
	if result := lifecycle(); result.AcceptedRevision != result.ConfirmedRevision || result.AcceptedRevision == 0 || !result.DeliveryReady || result.ActiveReview != nil {
		t.Fatalf("missing acceptance receipt for approved revision: %+v", result)
	}
	source = startReview()
	if _, err := deliver(accept); !errors.Is(err, service.ErrHumanRequestConflict) {
		t.Fatalf("already accepted evidence prompted another review: %v", err)
	}
	dbfx.Exec(t, "UPDATE issue SET description_revision=description_revision+1 WHERE id=$1", leaf)
	if result := lifecycle(); result.AcceptedRevision != 0 {
		t.Fatalf("changed evidence was still covered by the previous receipt: %+v", result)
	}
	recheck, err := deliver(accept)
	if err != nil {
		t.Fatal(err)
	}
	var pending service.HumanRequestInput
	if err := json.Unmarshal(recheck.Payload, &pending); err != nil {
		t.Fatal(err)
	}
	if len(pending.AcceptanceChecks) != 2 || !pending.AcceptanceChecks[0].NeedsRecheck || pending.AcceptanceChecks[1].NeedsRecheck {
		t.Fatalf("recheck does not isolate changed delivery: %+v", pending.AcceptanceChecks)
	}
}

func TestRequirementBreakdownCreatesReviewedTasksOnce(t *testing.T) {
	ctx := t.Context()
	// The normal issue create path also initializes the workspace counter.
	root := blockerTestIssue(t, map[string]any{"kind": "requirement", "status": "todo", "description": "Approved plan scope"})
	confirmRequirementFixture(t, root.ID, "Approved plan scope")
	dbfx.Cleanup(t, "DELETE FROM issue WHERE parent_issue_id=$1", root.ID)
	dbfx.Cleanup(t, "DELETE FROM issue_blocker WHERE issue_id IN (SELECT id FROM issue WHERE parent_issue_id=$1)", root.ID)
	agent := dbfx.Agent(t, "Planning agent", testRuntimeID)
	sourceID := dbfx.Task(t, agent, testutil.Cols{
		"issue_id": root.ID, "runtime_id": testRuntimeID, "status": "running",
		"originator_user_id": testUserID, "accountable_user_id": testUserID,
	})
	dbfx.Cleanup(t, "DELETE FROM human_request WHERE source_task_id=$1", sourceID)
	source, err := testHandler.Queries.GetAgentTask(ctx, parseUUID(sourceID))
	if err != nil {
		t.Fatal(err)
	}

	card, err := testHandler.TaskService.CreateHumanRequest(auth.WithTrustedInternalTaskActor(ctx), source, parseUUID(testWorkspaceID), service.HumanRequestInput{
		Key: service.RequirementBreakdownKey, Kind: "input", Title: "Review delivery tasks",
		ActionLabel: "Create tasks", InputLabel: "Selected delivery tasks", Next: "Selected tasks will be created",
		RequirementPlan: []service.RequirementPlanItem{
			{Key: "api", Title: "Create API", Deliverable: "Validated endpoint", Acceptance: "Endpoint returns the selected records", Owner: "member"},
			{Key: "ui", Title: "Create UI", Deliverable: "List screen", Acceptance: "Shows the records", Owner: "agent", DependsOn: []string{"api"}},
			{Key: "notes", Title: "Optional notes", Deliverable: "Notes", Acceptance: "Notes are available", Owner: "unassigned"},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	respond := func(answer string, status int) humanRequestResponse {
		t.Helper()
		var out humanRequestResponse
		request := withURLParam(newRequest("POST", "/", service.HumanRequestAnswer{
			Revision: card.Revision, Decision: "input", Answer: answer,
		}), "requestId", uuidToString(card.ID))
		result := testutil.Call(t, testHandler.RespondHumanRequest, request).Want(status)
		if status == http.StatusOK {
			result.JSON(&out)
		}
		return out
	}
	respond(`[{"key":"ui","start":true}]`, http.StatusBadRequest)
	respond(`[{"key":"api","title":"Merged task"},{"key":"ui","title":"MERGED    Task"}]`, http.StatusBadRequest)
	if n := dbfx.Count(t, "SELECT count(*) FROM issue WHERE parent_issue_id=$1", root.ID); n != 0 {
		t.Fatalf("incomplete plan created %d tasks", n)
	}
	intervening := blockerTestIssue(t, map[string]any{"parent_issue_id": root.ID, "title": "Another delivery"})
	respond(`[{"key":"api","title":"Another delivery"},{"key":"ui","start":true}]`, http.StatusConflict)
	if n := dbfx.Count(t, "SELECT count(*) FROM issue WHERE parent_issue_id=$1 AND id<>$2", root.ID, intervening.ID); n != 0 {
		t.Fatalf("unreviewed prerequisite created %d tasks", n)
	}
	dbfx.Exec(t, "UPDATE issue SET parent_issue_id=NULL WHERE id=$1", intervening.ID)
	selection := `[{"key":"api","title":"Deliver API","acceptance":"Endpoint rejects unauthorized requests"},{"key":"ui","start":true}]`
	created := respond(selection, http.StatusOK)
	replayed := respond(selection, http.StatusOK)
	if string(created.Response) != string(replayed.Response) {
		t.Fatalf("replayed receipt changed: %s vs %s", created.Response, replayed.Response)
	}
	children, err := testHandler.Queries.ListRequirementSubIssues(ctx, db.ListRequirementSubIssuesParams{
		WorkspaceID: parseUUID(testWorkspaceID), RequirementIssueID: parseUUID(root.ID),
	})
	if err != nil || len(children) != 2 {
		t.Fatalf("created %d delivery tasks, error %v", len(children), err)
	}
	for _, child := range children {
		if child.Title == "Create UI" {
			admission, err := testHandler.Queries.GetIssueRunAdmission(ctx, child.ID)
			if err != nil || !admission.Blocked || child.AssigneeID != parseUUID(agent) {
				t.Fatalf("expected assigned UI to wait for API delivery: %+v, %v", child, err)
			}
		} else if child.Title != "Deliver API" || child.AssigneeID != parseUUID(testUserID) || child.Status != "backlog" ||
			!strings.Contains(child.Description.String, "Endpoint rejects unauthorized requests") {
			t.Fatalf("expected amended and parked API issue: %+v", child)
		}
	}
}

func TestRequirementDeliveryTreeReadiness(t *testing.T) {
	ctx := t.Context()
	project := dbfx.Project(t, "Delivery scope")
	other := dbfx.Project(t, "Restricted scope", testutil.Cols{"visibility": "private"})
	root := blockerTestIssue(t, map[string]any{"kind": "requirement", "project_id": project, "description": "Reviewed scope", "status": "todo"})
	confirmRequirementFixture(t, root.ID, "Reviewed scope")
	child := dbfx.Issue(t, "Delivery branch", testutil.Cols{"parent_issue_id": root.ID, "project_id": project, "status": "done"})
	ws, id := parseUUID(testWorkspaceID), parseUUID(root.ID)
	check := func(ready, sameProject bool) {
		t.Helper()
		var out RequirementResponse
		request := withURLParam(newRequest("GET", "/", nil), "id", root.ID)
		testutil.Call(t, testHandler.GetRequirement, request).Want(http.StatusOK).JSON(&out)
		if out.DeliveryReady != ready {
			t.Fatalf("delivery_ready = %t, want %t", out.DeliveryReady, ready)
		}
		rows, err := testHandler.Queries.ListProjectDeliveryRequirements(ctx, db.ListProjectDeliveryRequirementsParams{
			WorkspaceID: ws, ProjectID: parseUUID(project),
		})
		if err != nil {
			t.Fatal(err)
		}
		if len(rows) != 1 || rows[0].ID != id || rows[0].SameProject != sameProject ||
			(rows[0].SameProject && rows[0].Unfinished == 0 && rows[0].HasDelivery) != ready {
			t.Fatalf("project delivery readiness disagrees with requirement: %+v", rows)
		}
		evidence, err := testHandler.Queries.ListRequirementDeliveryEvidence(ctx, db.ListRequirementDeliveryEvidenceParams{WorkspaceID: ws, IssueID: id})
		if err != nil {
			t.Fatal(err)
		}
		if (!ready && len(evidence) != 0) || (ready && (len(evidence) != 1 || evidence[0].IssueID != parseUUID(child))) {
			t.Fatalf("unexpected visible review evidence: %+v", evidence)
		}
	}

	check(true, true)
	var legacy, legacyBranch string
	dbfx.QueryRow(t, `SELECT encode(sha256(convert_to(jsonb_build_array(item)::text,'UTF8')),'hex'),
		encode(sha256(convert_to((item - 0)::text,'UTF8')),'hex')
		FROM (SELECT jsonb_build_array(id,project_id,status,description_revision,acceptance_criteria,
		null,null,null,'[]'::jsonb) AS item FROM issue WHERE id=$1) branch`, child).Scan(&legacy, &legacyBranch)
	evidence, err := testHandler.Queries.ListRequirementDeliveryEvidence(ctx, db.ListRequirementDeliveryEvidenceParams{WorkspaceID: ws, IssueID: id})
	if err != nil || len(evidence) != 1 || evidence[0].DeliveryFingerprint != legacy || evidence[0].Fingerprint != legacyBranch {
		t.Fatalf("flat delivery lost its previous receipt: %+v, %v", evidence, err)
	}
	leaf := dbfx.Issue(t, "Nested task", testutil.Cols{"parent_issue_id": child, "project_id": project, "status": "todo"})
	check(false, true)
	dbfx.Exec(t, "UPDATE issue SET status='cancelled' WHERE id=$1", leaf)
	check(true, true)
	dbfx.Exec(t, "UPDATE issue SET status='cancelled' WHERE id=$1", child)
	check(false, true)
	dbfx.Exec(t, "UPDATE issue SET status='done' WHERE id IN ($1,$2)", child, leaf)
	check(true, true)
	dbfx.Exec(t, "UPDATE issue SET project_id=$1 WHERE id=$2", other, leaf)
	check(false, false)
	dbfx.Exec(t, "UPDATE issue SET project_id=$1 WHERE id=$2", project, leaf)
	blocker := dbfx.Issue(t, "Delivery prerequisite", testutil.Cols{"status": "cancelled", "project_id": project})
	if err := service.AddIssueBlocker(ctx, testHandler.Queries, ws, parseUUID(leaf), parseUUID(blocker), "member", parseUUID(testUserID)); err != nil {
		t.Fatal(err)
	}
	check(true, true)
	if err := service.AddIssueDeliveryBlocker(ctx, testHandler.Queries, ws, parseUUID(leaf), parseUUID(blocker), "member", parseUUID(testUserID)); err != nil {
		t.Fatal(err)
	}
	check(false, true)
	dbfx.Exec(t, "UPDATE issue SET status='done' WHERE id=$1", blocker)
	check(true, true)
	rootBlocker := dbfx.Issue(t, "Root prerequisite", testutil.Cols{"status": "todo", "project_id": project})
	dbfx.Insert(t, "issue_dependency", testutil.Cols{"issue_id": rootBlocker, "depends_on_issue_id": root.ID, "type": "blocks"})
	check(false, true)
	dbfx.Exec(t, "UPDATE issue SET status='done' WHERE id=$1", rootBlocker)
	check(true, true)
	dbfx.Exec(t, "UPDATE issue SET parent_issue_id=$1 WHERE id=$2", leaf, root.ID)
	check(false, false)
	dbfx.Exec(t, "UPDATE issue SET parent_issue_id=NULL WHERE id=$1", root.ID)
}
