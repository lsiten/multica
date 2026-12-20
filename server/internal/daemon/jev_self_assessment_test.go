package daemon

import (
	"context"
	"encoding/json"
	"maps"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/pkg/protocol"
)

func TestSelfAssessmentRecordsEvidenceWithoutModelRequests(t *testing.T) {
	var requests atomic.Int32
	endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		w.WriteHeader(500)
	}))
	defer endpoint.Close()
	for _, environment := range []map[string]string{nil, {"OPENAI_BASE_URL": endpoint.URL, "OPENAI_API_KEY": "provider-test-value", "MULTICA_JEV_SYSTEMONE": "1"}} {
		cfg := protocol.DefaultWorkspaceJevConfig()
		task := Task{ID: "current-task", IssueIdentifier: "MUL-41", Agent: &AgentData{ID: "agent-a", CustomEnv: environment}, JevConfig: &cfg}
		initial := maps.Clone(environment)
		d := &Daemon{cfg: Config{LLM2JevMaxConcurrency: 2, LLM2JevTimeout: time.Minute}}
		reports := make(chan protocol.JevDecisionLog, 50)
		ctx := withJevDecisionReporter(t.Context(), func(_ string, record protocol.JevDecisionLog) error { reports <- record; return nil })
		config, closer, err := d.startTaskConfiguredJevMCP(ctx, task, "codex", nil)
		if err != nil || closer == nil {
			t.Fatalf("startup failed: %v", err)
		}
		defer closer.Close()
		set := closer.(*configuredJevMCPSet)
		url := llm2jevMCPURL(t, config)
		invoke := func(name string, args any) map[string]any {
			return callLLM2JevMCP(t, url, "tools/call", map[string]any{"name": name, "arguments": args})
		}
		decode := func(result map[string]any) map[string]any {
			t.Helper()
			if result["isError"] == true {
				t.Fatalf("unexpected rejection: %v", result)
			}
			var output map[string]any
			if err := json.Unmarshal([]byte(result["content"].([]any)[0].(map[string]any)["text"].(string)), &output); err != nil {
				t.Fatal(err)
			}
			return output
		}
		caps := decode(invoke(llm2jevMCPCapabilityTool, map[string]any{}))
		run := caps["run_id"].(string)
		if caps["mode"] != "self_assessment" || caps["returns_probabilities"] != false || run == "" {
			t.Fatalf("unexpected capabilities: %v", caps)
		}
		checks := []selfJudgment{{Criterion: "first condition", Verdict: "satisfied", Evidence: []int{0}}, {Criterion: "second condition", Verdict: "incomplete", Evidence: []int{1}, Gap: "one assertion failed"}}
		input := selfInput{TaskID: task.ID, RunID: run, Attempt: 1, Goal: "Implement MUL-41", Evidence: []string{"first test passed", "second test failed"}, Assessments: checks}
		decision := decode(invoke(llm2jevMCPToolName, input))
		if decision["verdict"] != "incomplete" || set.completionVerification().Verified {
			t.Fatalf("candidate judgment satisfied the completion gate: %v", decision)
		}
		out := decode(invoke(llm2jevMCPCompletionTool, input))
		if out["verdict"] != "incomplete" || set.completionVerification().Verified {
			t.Fatalf("missing criterion accepted: %v", out)
		}
		input.Attempt = 2
		checks[1] = selfJudgment{Criterion: "second condition", Verdict: "uncertain", Evidence: []int{1}, Uncertainty: "result unavailable"}
		if decode(invoke(llm2jevMCPCompletionTool, input))["verdict"] != "uncertain" || set.completionVerification().Verified {
			t.Fatal("uncertainty accepted")
		}
		input.Attempt = 3
		checks[1] = selfJudgment{Criterion: "second condition", Verdict: "satisfied", Evidence: []int{1}}
		input.Evidence[1] = "second test passed"
		out = decode(invoke(llm2jevMCPCompletionTool, input))
		v := set.completionVerification()
		if !v.Verified || v.Mode != selfAssessmentMode || v.Calibrated || v.Confidence != nil || v.Probabilities != nil || out["calibrated"] != false || out["probabilities"] != nil {
			t.Fatalf("invalid self-assessment: %+v", v)
		}
		input.Attempt = 4
		checks[1].Evidence = []int{2}
		if invoke(llm2jevMCPCompletionTool, input)["isError"] != true || set.completionVerification().Verified {
			t.Fatal("bad evidence reference did not invalidate completion")
		}
		checks[1].Evidence = []int{1}
		input.Attempt = 3
		if invoke(llm2jevMCPCompletionTool, input)["isError"] != true || set.completionVerification().Verified {
			t.Fatal("stale result restored completion")
		}
		input.Attempt = 5
		input.RunID = "old-run"
		if invoke(llm2jevMCPCompletionTool, input)["isError"] != true {
			t.Fatal("foreign run accepted")
		}
		input.RunID = run
		input.TaskID = "other-task"
		if invoke(llm2jevMCPCompletionTool, input)["error_code"] != "completion_task_mismatch" {
			t.Fatal("foreign task accepted")
		}
		input.TaskID = task.ID
		input.Goal = "MUL-415"
		if invoke(llm2jevMCPCompletionTool, input)["error_code"] != "completion_goal_mismatch" {
			t.Fatal("partial goal match accepted")
		}
		if !maps.Equal(initial, task.Agent.CustomEnv) || requests.Load() != 0 {
			t.Fatal("self-assessment touched the provider")
		}
		if len(reports) == 0 {
			t.Fatal("missing audit logs")
		}
		for len(reports) > 0 {
			record := <-reports
			if record.EvaluationMode != selfAssessmentMode || len(record.Requests) != 0 || record.Validate() != nil ||
				strings.Contains(record.Input+record.Output, "provider-test-value") {
				t.Fatalf("unexpected log: %+v", record)
			}
		}
		ec := d.buildEvaluationContext(task, "codex", &cfg, endpoint.URL, "provider-test-value")
		if ec.Validate() != nil || ec.ResolvedEndpoint != "" || ec.ResolvedCredential != "" || ec.UsageRequired {
			t.Fatal("self-assessment leaked model configuration")
		}
	}
}

func TestSelfAssessmentCancellationAndAttemptIsolation(t *testing.T) {
	s := &llm2jevMCPServer{taskID: "task", self: newSelfAssessmentRun(), gate: newCompletionGate("task")}
	raw, _ := json.Marshal(selfInput{TaskID: "task", RunID: s.self.id, Attempt: 1, Goal: "task", Evidence: []string{"observed"}, Assessments: []selfJudgment{{Criterion: "done", Verdict: "satisfied", Evidence: []int{0}}}})
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := s.recordSelfAssessment(ctx, raw, true); err == nil || s.gate.status().Verified {
		t.Fatal("cancelled assessment was accepted")
	}
	earlier, ok := s.self.accept(true, 2, s.gate)
	if !ok {
		t.Fatal("failed to claim attempt")
	}
	later, _ := s.self.accept(true, 3, s.gate)
	s.gate.fail(later, "missing_evidence")
	s.gate.recordForAttempt(earlier, "task", "task", []string{"done"}, []string{"observed"}, "satisfied")
	if s.gate.status().Verified || s.gate.status().Reason != "missing_evidence" {
		t.Fatal("late result replaced a later failure")
	}
}
