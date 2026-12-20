package service

import (
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/testutil"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func TestGroupChatSpecialistAccessAtStart(t *testing.T) {
	pool := sharedTestPool(t)
	q := db.New(pool)
	fx := testutil.New(pool, "", "")
	suffix := fmt.Sprint(time.Now().UnixNano())
	owner := fx.User(t, "Owner", "chat-member-"+suffix+"@example.test")
	other := fx.User(t, "Other", "chat-other-"+suffix+"@example.test")
	ws := fx.Workspace(t, "Chat participants", "chat-participants-"+suffix, testutil.Cols{"issue_prefix": "GROUP"})
	fx.WorkspaceID, fx.UserID = ws, owner
	fx.Member(t, ws, owner, "owner")
	fx.Member(t, ws, other, "member")
	runtime := fx.Runtime(t, "Runtime")
	lead := fx.Agent(t, "Lead", runtime)
	specialist := fx.Agent(t, "Specialist", runtime)
	squad := fx.Squad(t, "Team", lead)
	fx.SquadMember(t, squad, "agent", specialist)
	project := fx.Project(t, "Project")
	chatID := fx.ChatSession(t, lead, testutil.Cols{"kind": "group", "squad_id": squad, "project_id": project})
	fx.Exec(t, "INSERT INTO chat_participant(chat_session_id,member_type,member_id) VALUES ($1,'agent',$2)", chatID, specialist)
	fx.Cleanup(t, "DELETE FROM chat_participant WHERE chat_session_id=$1", chatID)
	task := db.AgentTaskQueue{AgentID: util.MustParseUUID(specialist), RuntimeID: util.MustParseUUID(runtime),
		SquadID: util.MustParseUUID(squad), ChatSessionID: util.MustParseUUID(chatID), InitiatorUserID: util.MustParseUUID(owner),
		Context: []byte(fmt.Sprintf("{\"project_id\":%q}", project))}
	check := func(name string, allowed bool) {
		t.Helper()
		err := checkChatTaskStartScope(t.Context(), q, task)
		if (allowed && err != nil) || (!allowed && !errors.Is(err, ErrChatTaskScopeChanged)) {
			t.Fatalf("%s access, allowed=%v err=%v", name, allowed, err)
		}
	}
	check("original", true)
	fx.Exec(t, "UPDATE agent SET owner_id=$2 WHERE id=$1", specialist, other)
	check("invocation revoked", false)
	fx.Exec(t, "UPDATE agent SET permission_mode='public_to' WHERE id=$1", specialist)
	fx.Exec(t, "INSERT INTO agent_invocation_target(agent_id,target_type,target_id) VALUES ($1,'workspace',$2)", specialist, ws)
	fx.Cleanup(t, "DELETE FROM agent_invocation_target WHERE agent_id=$1", specialist)
	check("invocation granted", true)
	fx.Exec(t, "UPDATE project SET visibility='private' WHERE id=$1", project)
	check("project hidden from the agent owner", false)
	fx.Exec(t, "UPDATE project SET visibility='workspace' WHERE id=$1", project)
	check("project access restored", true)
	fx.Exec(t, "UPDATE agent SET owner_id=$2 WHERE id=$1", specialist, owner)
	otherProject := fx.Project(t, "Other project")
	fx.Exec(t, "INSERT INTO agent_project_binding(agent_id,project_id,created_by,active) VALUES($1,$2,$3,true)", specialist, otherProject, owner)
	fx.Cleanup(t, "DELETE FROM agent_project_binding WHERE agent_id=$1", specialist)
	check("project restricted", false)
	fx.Exec(t, "DELETE FROM agent_project_binding WHERE agent_id=$1", specialist)
	fx.Exec(t, "DELETE FROM squad_member WHERE squad_id=$1 AND member_id=$2", squad, specialist)
	check("removed from squad", false)
	fx.SquadMember(t, squad, "agent", specialist)
	check("rejoined", true)
	fx.Exec(t, "DELETE FROM chat_participant WHERE chat_session_id=$1 AND member_id=$2", chatID, specialist)
	check("removed from group", false)
	task.AgentID = util.MustParseUUID(lead)
	check("lead", true)
	task.RuntimeID = util.MustParseUUID(fx.Runtime(t, "Another runtime"))
	check("runtime changed", false)
}
