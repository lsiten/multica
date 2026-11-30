package daemon

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"sync/atomic"
	"testing"
)

func TestSystemOneCompletionVerifiesEachCriterionInOneRequest(t *testing.T) {
	for _, tc := range []struct {
		name      string
		scores    map[string]float64
		verdict   string
		missing   []string
		uncertain []string
	}{
		{"satisfied", map[string]float64{"criterion_1": 0.9, "criterion_2": 0.95}, "satisfied", nil, nil},
		{"uncertain", map[string]float64{"criterion_1": 0.51, "criterion_2": 0.95}, "uncertain", nil, []string{"report exists"}},
		{"incomplete", map[string]float64{"criterion_1": 0.51, "criterion_2": 0.1}, "incomplete", []string{"report contains test results"}, []string{"report exists"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var calls atomic.Int32
			model := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				answers := map[string]any{}
				for id, score := range tc.scores {
					answers[id] = map[string]any{"type": "noul", "noul": score}
				}
				_ = json.NewEncoder(w).Encode(map[string]any{"answers": answers})
			}))
			defer model.Close()
			task := Task{ID: "completion-run", Agent: &AgentData{Model: "fixture", CustomEnv: map[string]string{
				"OPENAI_BASE_URL": model.URL, "MULTICA_JEV_SYSTEMONE": "1",
			}}}
			config, set, err := startTaskLLM2JevMCP(context.Background(), task.ID, "claude", task, nil)
			if err != nil {
				t.Fatal(err)
			}
			defer set.Close()
			result := callLLM2JevMCP(t, llm2jevMCPURL(t, config), "tools/call", map[string]any{
				"name": llm2jevMCPCompletionTool,
				"arguments": map[string]any{
					"criteria": []string{"report exists", "report contains test results"},
					"evidence": []string{"Current run: report.md was written and inspected for test results."},
				},
			})
			if result["isError"] == true {
				t.Fatalf("completion failed: %v", result)
			}
			var completion struct {
				Verdict   string   `json:"verdict"`
				Missing   []string `json:"missing"`
				Uncertain []string `json:"uncertain"`
			}
			payload := result["content"].([]any)[0].(map[string]any)["text"].(string)
			if err := json.Unmarshal([]byte(payload), &completion); err != nil {
				t.Fatal(err)
			}
			if completion.Verdict != tc.verdict || !slices.Equal(completion.Missing, tc.missing) || !slices.Equal(completion.Uncertain, tc.uncertain) {
				t.Fatalf("unexpected completion: %s", payload)
			}
			if got := set.completionVerification(); got.Verified != (tc.verdict == "satisfied") || got.Confidence != nil || len(got.Probabilities) != 0 {
				t.Fatalf("unexpected gate: %+v", got)
			}
			if got := calls.Load(); got != 1 {
				t.Fatalf("provider calls = %d, want 1", got)
			}
		})
	}
}

func TestSystemOneCompletionThroughBrokerChargesTaskBudget(t *testing.T) {
	model := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"answers":{"completion":{"type":"noul","noul":0.99}},"usage":{"input_tokens":20,"output_tokens":1}}`))
	}))
	defer model.Close()
	broker, err := startBuiltinMCPBroker(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer broker.close()
	ctx, budget, cancel := newTaskUsageBudget(t.Context(), &AutonomyPolicy{MaxTokenCount: 10})
	defer cancel(nil)
	task := Task{ID: "budget-run", Agent: &AgentData{Model: "fixture", CustomEnv: map[string]string{
		"OPENAI_BASE_URL": model.URL, "MULTICA_JEV_SYSTEMONE": "1",
	}}}
	config, set, err := startTaskLLM2JevMCPAtWithLimitsAndBroker(ctx, task.ID, "claude", task, nil, "127.0.0.1", "", 1, llm2jevMCPCallTimeout, 1, broker)
	if err != nil {
		t.Fatal(err)
	}
	defer set.Close()
	result := callLLM2JevMCP(t, llm2jevMCPURL(t, config), "tools/call", map[string]any{
		"name": llm2jevMCPCompletionTool,
		"arguments": map[string]any{
			"criteria": []string{"report exists"},
			"evidence": []string{"Current run produced report.md."},
		},
	})
	if result["isError"] != true || budget.Check() == nil || set.completionVerification().Verified {
		t.Fatalf("completion exceeded the task budget: result=%v budget=%v gate=%+v", result, budget.Check(), set.completionVerification())
	}
}
