package handler

import (
	"net/http"
	"testing"

	"github.com/google/uuid"
	"github.com/multica-ai/multica/server/internal/testutil"
)

func TestChatGroupInvitationsUseExecutionScope(t *testing.T) {
	if testPool == nil {
		t.Skip("test database unavailable")
	}
	runtime := handlerTestRuntimeID(t)
	lead := dbfx.Agent(t, "Group owner", runtime)
	specialist := dbfx.Agent(t, "Invited agent", runtime)
	squad := dbfx.Squad(t, "Chat team", lead)
	group := dbfx.ChatSession(t, lead, testutil.Cols{"kind": "group", "squad_id": squad, "explicitly_created_at": testutil.Raw("now()")})
	dbfx.Cleanup(t, "DELETE FROM chat_participant WHERE chat_session_id=$1", group)
	add := func(kind, id string, status int) {
		t.Helper()
		request := withURLParam(withChatTestWorkspaceCtx(t, newRequest(http.MethodPost, "/participants", map[string]string{"member_type": kind, "member_id": id})), "sessionId", group)
		testutil.Call(t, testHandler.AddGroupParticipant, request).Want(status)
	}
	add("agent", specialist, http.StatusConflict)
	add("member", uuid.NewString(), http.StatusNotFound)
	dbfx.SquadMember(t, squad, "agent", specialist)
	add("agent", specialist, http.StatusCreated)
	add("agent", specialist, http.StatusConflict)
	other := createTestMember(t, "invited-"+uuid.NewString()+"@example.test")
	dbfx.Exec(t, "UPDATE agent SET owner_id=$2 WHERE id=$1", specialist, other)
	add("agent", specialist, http.StatusForbidden)
	add("member", other, http.StatusCreated)
	create := withChatTestWorkspaceCtx(t, newRequest(http.MethodPost, "/groups", map[string]any{
		"agent_id": lead, "squad_id": squad, "participants": []map[string]string{{"member_type": "agent", "member_id": specialist}},
	}))
	testutil.Call(t, testHandler.CreateGroupChat, create).Want(http.StatusForbidden)
	var n int
	if err := testPool.QueryRow(t.Context(), "SELECT count(*) FROM chat_session WHERE agent_id=$1", lead).Scan(&n); err != nil || n != 1 {
		t.Fatalf("rejected creation changed the session count: %d, %v", n, err)
	}
	remove := withChatTestWorkspaceCtx(t, newRequest(http.MethodDelete, "/participants", nil))
	remove = withURLParams(remove, "sessionId", group, "memberType", "agent", "memberID", lead)
	testutil.Call(t, testHandler.RemoveGroupParticipant, remove).Want(http.StatusConflict)
}

func TestChatRequiredProjectCannotBeClearedOrInvitedAway(t *testing.T) {
	if testPool == nil {
		t.Skip("test database unavailable")
	}
	runtime := handlerTestRuntimeID(t)
	lead := dbfx.Agent(t, "Required project lead", runtime)
	unrestricted := dbfx.Agent(t, "Unrestricted group lead", runtime)
	project := dbfx.Project(t, "Required chat project", testutil.Cols{"lead_type": "agent", "lead_id": lead})
	session := dbfx.ChatSession(t, lead, testutil.Cols{"project_id": project, "explicitly_created_at": testutil.Raw("now()")})
	group := dbfx.ChatSession(t, unrestricted, testutil.Cols{"kind": "group", "explicitly_created_at": testutil.Raw("now()")})
	req := withURLParam(withChatTestWorkspaceCtx(t, newRequest(http.MethodPatch, "/session", map[string]any{"project_id": nil})), "sessionId", session)
	testutil.Call(t, testHandler.UpdateChatSession, req).Want(http.StatusConflict)
	req = withURLParam(withChatTestWorkspaceCtx(t, newRequest(http.MethodPost, "/participants", map[string]any{"member_type": "agent", "member_id": lead})), "sessionId", group)
	testutil.Call(t, testHandler.AddGroupParticipant, req).Want(http.StatusConflict)
	req = withChatTestWorkspaceCtx(t, newRequest(http.MethodPost, "/session", map[string]any{"agent_id": lead}))
	testutil.Call(t, testHandler.CreateChatSession, req).Want(http.StatusConflict)
	chat, err := testHandler.Queries.GetChatSession(t.Context(), parseUUID(session))
	if err != nil || chat.ProjectID != parseUUID(project) {
		t.Fatalf("chat binding changed: %v", err)
	}
	if n := dbfx.Count(t, `SELECT count(*) FROM chat_participant WHERE chat_session_id=$1 AND member_id=$2`, group, lead); n != 0 {
		t.Fatal("out-of-scope participant was added")
	}
}
