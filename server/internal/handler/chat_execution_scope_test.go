package handler

import (
	"net/http"
	"slices"
	"testing"

	"github.com/multica-ai/multica/server/internal/testutil"
)

func TestChatExecutionScopeFullMembershipAndRevocation(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	runtimeID := handlerTestRuntimeID(t)
	lead := dbfx.Agent(t, "Scope lead", runtimeID)
	squad := dbfx.Squad(t, "Scope squad", lead)
	dbfx.SquadMember(t, squad, "agent", lead)
	for _, name := range []string{"second", "third"} {
		dbfx.SquadMember(t, squad, "agent", dbfx.Agent(t, name, runtimeID))
	}
	agent := dbfx.Agent(t, "Fourth member", runtimeID)
	dbfx.SquadMember(t, squad, "agent", agent)
	project := dbfx.Project(t, "Squad project")
	other := dbfx.Project(t, "Unrelated")
	dbfx.Exec(t, "INSERT INTO squad_project_binding (squad_id, project_id, active) VALUES ($1,$2,true)", squad, project)
	dbfx.Cleanup(t, "DELETE FROM squad_project_binding WHERE squad_id=$1", squad)
	request := func() chatExecutionScope {
		r := withURLParam(withChatTestWorkspaceCtx(t, newRequest(http.MethodGet, "/chat-execution-scope", nil)), "id", agent)
		var scope chatExecutionScope
		testutil.Call(t, testHandler.GetChatExecutionScope, r).Want(http.StatusOK).JSON(&scope)
		return scope
	}
	scope := request()
	if !scope.RequiresProject || !slices.Contains(scope.ProjectIDs, project) || slices.Contains(scope.ProjectIDs, other) {
		t.Fatalf("incorrect project scope: %+v", scope)
	}
	if !slices.ContainsFunc(scope.Squads, func(s chatSquadScope) bool { return s.ID == squad && slices.Contains(s.ProjectIDs, project) }) {
		t.Fatal("missing inherited project")
	}
	session := dbfx.ChatSession(t, agent, testutil.Cols{"project_id": project, "squad_id": squad, "explicitly_created_at": testutil.Raw("now()")})
	send := func(expected any) {
		req := withURLParam(withChatTestWorkspaceCtx(t, newRequest(http.MethodPost, "/messages", map[string]any{
			"content": "scope-bound message", "expected_context": expected,
		})), "sessionId", session)
		testutil.Call(t, testHandler.SendChatMessage, req).Want(http.StatusConflict)
	}
	send(map[string]any{"agent_id": agent, "project_id": other, "squad_id": squad})
	dbfx.Exec(t, "DELETE FROM squad_member WHERE squad_id=$1 AND member_id=$2", squad, agent)
	send(map[string]any{"agent_id": agent, "project_id": project, "squad_id": squad})
	var messages int
	if err := testPool.QueryRow(t.Context(), "SELECT count(*) FROM chat_message WHERE chat_session_id=$1", session).Scan(&messages); err != nil || messages != 0 {
		t.Fatalf("rejected sends persisted messages: count=%d err=%v", messages, err)
	}
	if slices.ContainsFunc(request().Squads, func(s chatSquadScope) bool { return s.ID == squad }) {
		t.Fatal("revoked squad remained selectable")
	}
}
