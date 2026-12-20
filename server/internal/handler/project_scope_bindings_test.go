package handler

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"

	"github.com/multica-ai/multica/server/internal/testutil"
)

func TestProjectExecutionScopeIncludesProjectLead(t *testing.T) {
	if testHandler == nil || testPool == nil {
		t.Skip("database not available")
	}
	lead := dbfx.Agent(t, "scope-project-lead", handlerTestRuntimeID(t))
	worker := dbfx.Agent(t, "scope-explicit-worker", handlerTestRuntimeID(t))
	project := dbfx.Project(t, "scope-effective-project", testutil.Cols{"lead_type": "agent", "lead_id": lead})

	request := squadScopeReq("", http.MethodGet, "/api/projects/"+project+"/execution-scope-bindings", nil, map[string]string{"id": project})
	response := httptest.NewRecorder()
	testHandler.GetProjectExecutionScopeBindings(response, request)
	if response.Code != http.StatusOK {
		t.Fatalf("get execution scope: status=%d body=%s", response.Code, response.Body.String())
	}
	var initial struct {
		AutoAgentIDs      []string `json:"auto_agent_ids"`
		EffectiveAgentIDs []string `json:"effective_agent_ids"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &initial); err != nil {
		t.Fatal(err)
	}
	if len(initial.AutoAgentIDs) != 1 || initial.AutoAgentIDs[0] != lead || !slices.Contains(initial.EffectiveAgentIDs, lead) || !slices.Contains(initial.EffectiveAgentIDs, worker) {
		t.Fatalf("lead scope response = %+v", initial)
	}

	request = squadScopeReq("", http.MethodPut, "/api/projects/"+project+"/execution-scope-bindings", map[string]any{"agent_ids": []string{worker}, "squad_ids": []string{}, "expected": explicitProjectBindings{AgentIDs: []string{}, SquadIDs: []string{}}}, map[string]string{"id": project})
	response = httptest.NewRecorder()
	testHandler.UpdateProjectExecutionScopeBindings(response, request)
	if response.Code != http.StatusOK {
		t.Fatalf("update execution scope: status=%d body=%s", response.Code, response.Body.String())
	}
	var updated struct {
		AgentIDs          []string `json:"agent_ids"`
		AutoAgentIDs      []string `json:"auto_agent_ids"`
		EffectiveAgentIDs []string `json:"effective_agent_ids"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &updated); err != nil {
		t.Fatal(err)
	}
	if len(updated.AgentIDs) != 1 || updated.AgentIDs[0] != worker || len(updated.AutoAgentIDs) != 1 || !slices.Contains(updated.EffectiveAgentIDs, lead) || !slices.Contains(updated.EffectiveAgentIDs, worker) {
		t.Fatalf("updated scope response = %+v", updated)
	}
}

func TestProjectExecutionScopeConcurrentEditors(t *testing.T) {
	if testPool == nil {
		t.Skip("test database unavailable")
	}
	project := dbfx.Project(t, "Concurrent bindings")
	alice := dbfx.Agent(t, "First", handlerTestRuntimeID(t))
	bob := dbfx.Agent(t, "Second", handlerTestRuntimeID(t))
	dbfx.Cleanup(t, "DELETE FROM agent_project_binding WHERE project_id=$1", project)
	submit := func(ids []string, expected *explicitProjectBindings) int {
		req := squadScopeReq("", http.MethodPut, "/api/projects/"+project+"/execution-scope-bindings", map[string]any{"agent_ids": ids, "squad_ids": []string{}, "expected": expected}, map[string]string{"id": project})
		w := httptest.NewRecorder()
		testHandler.UpdateProjectExecutionScopeBindings(w, req)
		return w.Code
	}
	initial := &explicitProjectBindings{AgentIDs: []string{}, SquadIDs: []string{}}
	if code := submit([]string{alice}, initial); code != 200 {
		t.Fatalf("initial code=%d", code)
	}
	previous := &explicitProjectBindings{AgentIDs: []string{alice}, SquadIDs: []string{}}
	if code := submit([]string{}, previous); code != 200 {
		t.Fatalf("remove code=%d", code)
	}
	if code := submit([]string{alice, bob}, previous); code != 409 {
		t.Fatalf("stale write code=%d", code)
	}
	if code := submit([]string{bob}, nil); code != 409 {
		t.Fatalf("unconditional write code=%d", code)
	}
	start := make(chan struct{})
	result := make(chan int, 2)
	for _, agent := range []string{alice, bob} {
		go func() { <-start; result <- submit([]string{agent}, initial) }()
	}
	close(start)
	codes := []int{<-result, <-result}
	slices.Sort(codes)
	if !slices.Equal(codes, []int{200, 409}) {
		t.Fatalf("concurrent writes: %v", codes)
	}
	saved, err := testHandler.Queries.GetProjectScopeBindings(t.Context(), parseUUID(project))
	if err != nil || len(saved.AgentIds) != 1 {
		t.Fatalf("wrong state: %+v %v", saved, err)
	}
}

func TestProjectExecutionScopeDoesNotReinstateRemovedAgent(t *testing.T) {
	if testPool == nil {
		t.Skip("test database unavailable")
	}
	project := dbfx.Project(t, "Binding snapshot")
	one := dbfx.Agent(t, "Original first", handlerTestRuntimeID(t))
	two := dbfx.Agent(t, "Original second", handlerTestRuntimeID(t))
	three := dbfx.Agent(t, "Another", handlerTestRuntimeID(t))
	dbfx.Cleanup(t, "DELETE FROM agent_project_binding WHERE project_id=$1", project)
	submit := func(ids []string, expected []string, code int) {
		t.Helper()
		body := map[string]any{"agent_ids": ids, "squad_ids": []string{}, "expected": explicitProjectBindings{AgentIDs: expected, SquadIDs: []string{}}}
		req := squadScopeReq("", http.MethodPut, "/api/projects/"+project+"/execution-scope-bindings", body, map[string]string{"id": project})
		testutil.Call(t, testHandler.UpdateProjectExecutionScopeBindings, req).Want(code)
	}
	read := func() []string {
		t.Helper()
		row, err := testHandler.Queries.GetProjectScopeBindings(t.Context(), parseUUID(project))
		if err != nil {
			t.Fatal(err)
		}
		return uuidsToStrings(row.AgentIds)
	}
	submit([]string{one, two}, []string{}, 200)
	old := read()
	submit([]string{one}, old, 200)
	first := read()
	names := map[string]string{one: "one", two: "two", three: "three"}
	observed := []string{}
	for _, id := range first {
		observed = append(observed, names[id])
	}
	raw, _ := json.Marshal(observed)
	t.Logf("Bindings after first editor: %s", raw)
	if !slices.Equal(first, []string{one}) {
		t.Fatal("first change lost")
	}
	submit([]string{one, two, three}, old, 409)
	second := read()
	t.Logf("Removed binding reinstated: %t", slices.Contains(second, two))
	if !slices.Equal(second, first) {
		t.Fatal("stale editor changed the current bindings")
	}
}
