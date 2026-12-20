package handler

import (
	"context"
	"net/http"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/events"
	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

// TestCreateGroupChatStandalone verifies a manually-created group chat is not a
// project default (is_project_default=false), carries no project (project_id
// null), includes the creator as a member participant, and — unlike a project's
// default group — can be archived manually.
func TestCreateGroupChatStandalone(t *testing.T) {
	agentID := createHandlerTestAgent(t, "StandaloneGroupAgent", []byte("[]"))

	body := map[string]any{
		"agent_id": agentID,
		"title":    "Standalone group",
		"participants": []map[string]any{
			{"member_type": "agent", "member_id": agentID},
		},
	}
	req := withChatTestWorkspaceCtx(t, newRequest("POST", "/api/chat/sessions/groups", body))

	var out ChatSessionResponse
	testutil.Call(t, testHandler.CreateGroupChat, req).Want(http.StatusCreated).JSON(&out)
	if out.ProjectID != nil {
		t.Fatalf("standalone group should have no project, got %v", out.ProjectID)
	}

	var kind, status string
	var isProjectDefault, projectNull bool
	if err := testPool.QueryRow(context.Background(),
		`SELECT kind, is_project_default, status, project_id IS NULL FROM chat_session WHERE id = $1`,
		out.ID).Scan(&kind, &isProjectDefault, &status, &projectNull); err != nil {
		t.Fatalf("load session: %v", err)
	}
	if kind != "group" {
		t.Errorf("kind = %q, want group", kind)
	}
	if isProjectDefault {
		t.Errorf("is_project_default = %t, want false (standalone group is not a project default)", isProjectDefault)
	}
	if status != "active" {
		t.Errorf("status = %q, want active", status)
	}
	if !projectNull {
		t.Errorf("project_id should be null for a standalone group")
	}

	// Participants: the creator (member) plus the requested agent.
	var n int
	if err := testPool.QueryRow(context.Background(),
		`SELECT count(*) FROM chat_participant WHERE chat_session_id = $1`, out.ID).Scan(&n); err != nil {
		t.Fatalf("count participants: %v", err)
	}
	if n != 2 {
		t.Errorf("participant count = %d, want 2 (creator + requested agent)", n)
	}
	var memberCount int
	if err := testPool.QueryRow(context.Background(),
		`SELECT count(*) FROM chat_participant WHERE chat_session_id = $1 AND member_type = 'member'`,
		out.ID).Scan(&memberCount); err != nil {
		t.Fatalf("count member participants: %v", err)
	}
	if memberCount < 1 {
		t.Errorf("creator should be added as a member participant, got %d", memberCount)
	}

	// A standalone group is not a project default, so the manual-archive guard
	// must not flag it.
	loaded, err := testHandler.Queries.GetChatSession(context.Background(), parseUUID(out.ID))
	if err != nil {
		t.Fatalf("load session row: %v", err)
	}
	if isGroupChatManualArchive(loaded) {
		t.Errorf("standalone group must not be flagged as a manual archive target")
	}
}

// TestCreateGroupChatWithProject verifies a manually-created group may attach to
// a project while still being a standalone (non-default) group.
func TestCreateGroupChatWithProject(t *testing.T) {
	agentID := createHandlerTestAgent(t, "ProjectBoundGroupAgent", []byte("[]"))
	projectID := createChatProjectTestProject(t, testWorkspaceID, "Group Project", "")

	body := map[string]any{
		"agent_id":   agentID,
		"title":      "Project group",
		"project_id": projectID,
	}
	req := withChatTestWorkspaceCtx(t, newRequest("POST", "/api/chat/sessions/groups", body))

	var out ChatSessionResponse
	testutil.Call(t, testHandler.CreateGroupChat, req).Want(http.StatusCreated).JSON(&out)

	var isProjectDefault, projectSet bool
	if err := testPool.QueryRow(context.Background(),
		`SELECT is_project_default, project_id IS NOT NULL FROM chat_session WHERE id = $1`,
		out.ID).Scan(&isProjectDefault, &projectSet); err != nil {
		t.Fatalf("load session: %v", err)
	}
	if isProjectDefault {
		t.Errorf("is_project_default = %t, want false (a manual group is never a default even when bound to a project)", isProjectDefault)
	}
	if !projectSet {
		t.Errorf("project_id should be set for a project-bound group")
	}
}

func TestProjectDefaultGroupVisibleAndTerminal(t *testing.T) {
	if testPool == nil {
		t.Skip("test database unavailable")
	}
	lead := dbfx.Agent(t, "Default group agent", handlerTestRuntimeID(t))
	for _, terminal := range []bool{false, true} {
		body := map[string]any{"title": "Default group", "lead_type": "agent", "lead_id": lead}
		if terminal {
			delete(body, "lead_type")
			delete(body, "lead_id")
		}
		var project ProjectResponse
		testutil.Call(t, testHandler.CreateProject, newRequest(http.MethodPost, "/api/projects", body)).Want(201).JSON(&project)
		dbfx.Cleanup(t, "DELETE FROM project WHERE id=$1", project.ID)
		dbfx.Cleanup(t, "DELETE FROM chat_session WHERE project_id=$1", project.ID)
		dbfx.Cleanup(t, "DELETE FROM chat_participant WHERE chat_session_id IN (SELECT id FROM chat_session WHERE project_id=$1)", project.ID)
		if terminal {
			update := map[string]any{"status": "completed", "lead_type": "agent", "lead_id": lead}
			testutil.Call(t, testHandler.UpdateProject, squadScopeReq("", http.MethodPut, "/api/projects/"+project.ID, update, map[string]string{"id": project.ID})).Want(200)
		}
		chat, err := testHandler.Queries.GetProjectDefaultGroup(t.Context(), parseUUID(project.ID))
		if err != nil || !chat.ExplicitlyCreatedAt.Valid || chat.IsProjectDefault == false || (chat.Status == "archived") != terminal {
			t.Fatalf("group status=%s explicit=%v terminal=%v err=%v", chat.Status, chat.ExplicitlyCreatedAt.Valid, terminal, err)
		}
		members, err := testHandler.Queries.ListGroupParticipants(t.Context(), chat.ID)
		if err != nil || len(members) != 2 {
			t.Fatalf("members=%v err=%v", members, err)
		}
		if terminal {
			t.Logf("Default group status at project completion: %s", chat.Status)
		}
		if !terminal {
			_, err = testHandler.Queries.GetPublicChatSessionInWorkspace(t.Context(), db.GetPublicChatSessionInWorkspaceParams{ID: chat.ID, WorkspaceID: chat.WorkspaceID})
			if err != nil {
				t.Fatalf("cannot send first message: %v", err)
			}
		}
	}
}

func TestProjectGroupFirstSendParticipantsAndArchiveNotifications(t *testing.T) {
	requireDB(t)
	lead := dbfx.Agent(t, "Default group lead", handlerTestRuntimeID(t))
	worker := dbfx.Agent(t, "New participant", handlerTestRuntimeID(t))
	notifications := make(chan events.Event, 16)
	publish := func(e events.Event) {
		if e.WorkspaceID != testWorkspaceID || e.ChatSessionOwnerID != testUserID {
			return
		}
		select {
		case notifications <- e:
		default:
		}
	}
	testHandler.Bus.Subscribe(protocol.EventChatSessionCreated, publish)
	testHandler.Bus.Subscribe(protocol.EventChatSessionUpdated, publish)
	var project ProjectResponse
	testutil.Call(t, testHandler.CreateProject, newRequest(http.MethodPost, "/api/projects", map[string]any{
		"title": "Group notifications", "lead_type": "agent", "lead_id": lead,
	})).Want(201).JSON(&project)
	dbfx.Cleanup(t, "DELETE FROM project WHERE id=$1", project.ID)
	chat, err := testHandler.Queries.GetProjectDefaultGroup(t.Context(), parseUUID(project.ID))
	if err != nil {
		t.Fatal(err)
	}
	id := uuidToString(chat.ID)
	dbfx.Cleanup(t, "DELETE FROM chat_session WHERE id=$1", id)
	dbfx.Cleanup(t, "DELETE FROM chat_participant WHERE chat_session_id=$1", id)
	dbfx.Cleanup(t, "DELETE FROM agent_task_queue WHERE chat_session_id=$1", id)
	dbfx.Cleanup(t, "DELETE FROM chat_message WHERE chat_session_id=$1", id)
	check := func(wantType, wantStatus string, members int) {
		t.Helper()
		for {
			select {
			case event := <-notifications:
				if event.ChatSessionID != id {
					continue
				}
				if event.Type != wantType {
					t.Fatalf("unexpected event %s", event.Type)
				}
				if wantStatus != "" {
					payload, ok := event.Payload.(protocol.ChatSessionUpdatedPayload)
					if !ok || payload.ChatSessionID != id || payload.Status == nil || *payload.Status != wantStatus {
						t.Fatalf("wrong group update: %+v", event.Payload)
					}
				}
				rows, err := testHandler.Queries.ListGroupParticipants(t.Context(), chat.ID)
				if err != nil || len(rows) != members {
					t.Fatalf("members after commit=%d err=%v", len(rows), err)
				}
				return
			default:
				t.Fatalf("missing event %s %s", wantType, wantStatus)
			}
		}
	}
	check(protocol.EventChatSessionCreated, "", 2)
	params := map[string]string{"sessionId": id, "memberType": "agent", "memberID": worker}
	member := map[string]any{"member_type": "agent", "member_id": worker}
	testutil.Call(t, testHandler.AddGroupParticipant, squadScopeReq("", http.MethodPost, "/participants", member, params)).Want(201)
	check(protocol.EventChatSessionUpdated, "active", 3)
	testutil.Call(t, testHandler.RemoveGroupParticipant, squadScopeReq("", http.MethodDelete, "/participants/agent/"+worker, nil, params)).Want(200)
	check(protocol.EventChatSessionUpdated, "active", 2)
	testutil.Call(t, testHandler.SetChatSessionArchived, squadScopeReq("", http.MethodPatch, "/archive", map[string]any{"archived": true}, params)).Want(400)
	result := sendChatGuidance(t, id, map[string]any{"content": "Review the first message", "autonomy_policy": nil})
	if result.TaskID == "" || result.MessageID == "" {
		t.Fatal("first message was not accepted")
	}
	// A generated title can publish its own update after the first send.
	for len(notifications) > 0 {
		<-notifications
	}
	update := map[string]any{"status": "completed"}
	testutil.Call(t, testHandler.UpdateProject, squadScopeReq("", http.MethodPut, "/api/projects/"+project.ID, update, map[string]string{"id": project.ID})).Want(200)
	check(protocol.EventChatSessionUpdated, "archived", 2)
	task, err := testHandler.Queries.GetAgentTask(t.Context(), parseUUID(result.TaskID))
	if err != nil || task.Status != "cancelled" {
		t.Fatalf("task state %s err=%v", task.Status, err)
	}
}

func TestGroupQueueProtectsOriginalInputAndAttachment(t *testing.T) {
	requireDB(t)
	for _, timing := range []string{"during planning", "after planning"} {
		t.Run(timing, func(t *testing.T) {
			ctx := t.Context()
			rt := handlerTestRuntimeID(t)
			lead := dbfx.Agent(t, "Lead", rt)
			participants := []map[string]string{}
			for _, name := range []string{"Researcher", "Checker"} {
				participants = append(participants, map[string]string{"member_type": "agent", "member_id": dbfx.Agent(t, name, rt)})
			}
			var chat ChatSessionResponse
			testutil.Call(t, testHandler.CreateGroupChat, withChatTestWorkspaceCtx(t, newRequest(http.MethodPost, "/api/chat/sessions/groups", map[string]any{
				"agent_id": lead, "participants": participants, "title": "Review",
			}))).Want(201).JSON(&chat)
			id := chat.ID
			dbfx.Cleanup(t, "DELETE FROM chat_session WHERE id=$1", id)
			dbfx.Cleanup(t, "DELETE FROM chat_participant WHERE chat_session_id=$1", id)
			dbfx.Cleanup(t, "DELETE FROM agent_task_queue WHERE chat_session_id=$1", id)
			dbfx.Cleanup(t, "DELETE FROM chat_message WHERE chat_session_id=$1", id)
			file := dbfx.Insert(t, "attachment", testutil.Cols{
				"workspace_id": testWorkspaceID, "chat_session_id": id, "uploader_type": "member", "uploader_id": testUserID,
				"filename": "notes.txt", "content_type": "text/plain", "size_bytes": 5, "url": "https://files.example.test/notes.txt",
			})
			first := sendChatGuidance(t, id, map[string]any{"content": "Original instruction", "attachment_ids": []string{file}})
			markTaskRunning(t, ctx, first.TaskID)
			complete := func() {
				if _, err := testHandler.TaskService.CompleteTask(ctx, parseUUID(first.TaskID), completeResult(t, "Review sources."), "", "", "", false, "", ""); err != nil {
					t.Fatal(err)
				}
			}
			if timing == "after planning" {
				complete()
			}
			second := sendChatGuidance(t, id, map[string]any{"content": "Later instruction", "steer": false})
			if timing == "during planning" {
				complete()
			}
			sessionReq := func(method string) *http.Request {
				return withURLParam(withChatTestWorkspaceCtx(t, newRequest(method, "/pending", nil)), "sessionId", id)
			}
			var pending PendingChatTaskResponse
			testutil.Call(t, testHandler.GetPendingChatTask, sessionReq(http.MethodGet)).Want(200).JSON(&pending)
			if !second.Queued || pending.TaskID == second.TaskID || len(pending.QueuedTasks) != 1 || pending.QueuedTasks[0].MessageID != second.MessageID {
				t.Fatalf("expected only the user follow-up in queue: %+v", pending)
			}
			for _, action := range []string{"edit", "remove"} {
				req := cancelTaskByUserRequest(t, testUserID, pending.TaskID)
				req.URL.RawQuery = "expected_status=queued&chat_session_id=" + id + "&queue_action=" + action
				testutil.Call(t, testHandler.CancelTaskByUser, req).Want(http.StatusConflict)
			}
			testutil.Call(t, testHandler.ClearQueuedChatTasks, sessionReq(http.MethodDelete)).Want(204)
			var attached, followups, workers int
			err := testPool.QueryRow(ctx, `SELECT
				(SELECT count(*) FROM chat_message m JOIN attachment a ON a.chat_message_id=m.id WHERE m.id=$1 AND a.id=$2),
				(SELECT count(*) FROM chat_message WHERE id=$3),
				(SELECT count(*) FROM agent_task_queue WHERE chat_session_id=$4 AND status='queued'
					AND context->'group_collaboration'->>'phase'='specialist')`,
				first.MessageID, file, second.MessageID, id).Scan(&attached, &followups, &workers)
			if err != nil || attached != 1 || workers != 2 || followups != 0 {
				t.Fatalf("attached=%d followups=%d workers=%d err=%v", attached, followups, workers, err)
			}
		})
	}
}

func TestDeleteProjectRetiresDefaultAndPreservesOtherBindings(t *testing.T) {
	requireDB(t)
	ctx := t.Context()
	rt := handlerTestRuntimeID(t)
	lead := dbfx.Agent(t, "Lead", rt)
	worker := dbfx.Agent(t, "Reviewer", rt)
	squad := dbfx.Squad(t, "Team", worker)
	var project ProjectResponse
	testutil.Call(t, testHandler.CreateProject, newRequest(http.MethodPost, "/api/projects", map[string]any{
		"title": "Planning", "lead_type": "agent", "lead_id": lead,
	})).Want(201).JSON(&project)
	dbfx.Cleanup(t, "DELETE FROM project WHERE id=$1", project.ID)
	other := createChatProjectTestProject(t, testWorkspaceID, "Other", "")
	for _, pid := range []string{project.ID, other} {
		dbfx.Exec(t, "INSERT INTO agent_project_binding(agent_id,project_id) VALUES ($1,$2)", worker, pid)
		dbfx.Exec(t, "INSERT INTO squad_project_binding(squad_id,project_id) VALUES ($1,$2)", squad, pid)
		dbfx.Cleanup(t, "DELETE FROM agent_project_binding WHERE project_id=$1", pid)
		dbfx.Cleanup(t, "DELETE FROM squad_project_binding WHERE project_id=$1", pid)
	}
	chat, err := testHandler.Queries.GetProjectDefaultGroup(ctx, parseUUID(project.ID))
	if err != nil {
		t.Fatal(err)
	}
	id := uuidToString(chat.ID)
	dbfx.Cleanup(t, "DELETE FROM chat_session WHERE id=$1", id)
	dbfx.Cleanup(t, "DELETE FROM chat_participant WHERE chat_session_id=$1", id)
	dbfx.Cleanup(t, "DELETE FROM agent_task_queue WHERE chat_session_id=$1", id)
	dbfx.Cleanup(t, "DELETE FROM chat_message WHERE chat_session_id=$1", id)
	sent := sendChatGuidance(t, id, map[string]any{"content": "Check the plan"})
	dbfx.Insert(t, "human_request", testutil.Cols{
		"id": sent.TaskID, "workspace_id": testWorkspaceID, "agent_id": lead, "source_task_id": sent.TaskID, "recipient_id": testUserID,
		"chat_session_id": id, "request_key": "confirm", "payload": "{}", "expires_at": time.Now().Add(time.Hour),
	})
	testutil.Call(t, testHandler.DeleteProject, withURLParam(newRequest(http.MethodDelete, "/api/projects/"+project.ID, nil), "id", project.ID)).Want(204)
	after, err := testHandler.Queries.GetChatSession(ctx, chat.ID)
	if err != nil || after.ProjectID.Valid || after.IsProjectDefault || after.Status != "archived" {
		t.Fatalf("invalid archived group: %+v %v", after, err)
	}
	var kept bool
	err = testPool.QueryRow(ctx, `SELECT
	    (SELECT count(*)=1 FROM agent_project_binding WHERE agent_id=$1 AND project_id IN ($3,$4)) AND
	    (SELECT count(*)=1 FROM squad_project_binding WHERE squad_id=$2 AND project_id IN ($3,$4)) AND
	    EXISTS(SELECT 1 FROM agent_project_binding WHERE agent_id=$1 AND project_id=$4) AND
	    EXISTS(SELECT 1 FROM squad_project_binding WHERE squad_id=$2 AND project_id=$4) AND
	    EXISTS(SELECT 1 FROM human_request WHERE id=$5 AND status='cancelled') AND
	    EXISTS(SELECT 1 FROM agent_task_queue WHERE id=$5 AND status='cancelled') AND
	    EXISTS(SELECT 1 FROM chat_message WHERE id=$6)`, worker, squad, project.ID, other, sent.TaskID, sent.MessageID).Scan(&kept)
	if err != nil || !kept {
		t.Fatalf("expected only the surviving project's grants, stopped work and retained history: %v", err)
	}
}
