package daemon

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
	"sync"

	"github.com/google/uuid"
	"github.com/multica-ai/multica/server/internal/llm2jev"
)

const selfAssessmentMode = "self_assessment"

const selfAssessmentInstructions = "\nFor Jev decisions, use the evidence in this conversation. Call multica_llm2jev_capabilities for the current task, run, next attempt and schemas. Record candidate judgments with multica_llm2jev_evaluate. For completion, call multica_llm2jev_verify_completion with the actual goal and a separate assessment for every acceptance criterion. Cite observed evidence by its zero-based index. Report missing or uncertain items explicitly. Refresh capabilities before a new attempt. This records a self-assessment and makes no model request. It grants no permissions and cannot replace a required human decision."

// A fresh binding separates redispatches even when a task ID is reused.
// Candidate judgments and completion attempts do not advance one another.
type selfAssessmentRun struct {
	mu             sync.Mutex
	id             string
	nextDecision   uint64
	nextCompletion uint64
}

func newSelfAssessmentRun() *selfAssessmentRun {
	return &selfAssessmentRun{id: uuid.NewString(), nextDecision: 1, nextCompletion: 1}
}

func (run *selfAssessmentRun) next(completion bool) uint64 {
	run.mu.Lock()
	defer run.mu.Unlock()
	if completion {
		return run.nextCompletion
	}
	return run.nextDecision
}

func (run *selfAssessmentRun) accept(completion bool, attempt uint64, gate *completionGate) (uint64, bool) {
	run.mu.Lock()
	defer run.mu.Unlock()
	if completion {
		if attempt != run.nextCompletion {
			return 0, false
		}
		run.nextCompletion++
		return gate.begin(), true
	}
	if attempt != run.nextDecision {
		return 0, false
	}
	run.nextDecision++
	return 0, true
}

type selfJudgment struct {
	Criterion   string `json:"criterion"`
	Verdict     string `json:"verdict"`
	Evidence    []int  `json:"evidence_indices"`
	Gap         string `json:"gap,omitempty"`
	Uncertainty string `json:"uncertainty,omitempty"`
}
type selfInput struct {
	TaskID      string         `json:"task_id"`
	RunID       string         `json:"run_id"`
	Attempt     uint64         `json:"attempt"`
	Goal        string         `json:"goal"`
	Evidence    []string       `json:"evidence"`
	Assessments []selfJudgment `json:"assessments"`
}

func (s *llm2jevMCPServer) selfDescriptor(completion bool) map[string]any {
	name := llm2jevMCPCompletionTool
	description := "Record this run's self-assessment. Provide one judgment per acceptance criterion. Only complete evidence for every criterion satisfies the completion check. No model is called."
	if !completion {
		name = llm2jevMCPToolName
		description = "Record a decision made by the current agent. Identify each candidate or condition as a separate criterion. This does not complete the task or call a model."
	}
	text := map[string]any{"type": "string", "minLength": 1, "maxLength": 12000}
	judgment := map[string]any{"type": "object", "additionalProperties": false,
		"required": []string{"criterion", "verdict", "evidence_indices"},
		"properties": map[string]any{
			"criterion": text, "verdict": map[string]any{"type": "string", "enum": []string{"satisfied", "incomplete", "uncertain"}},
			"evidence_indices": map[string]any{"type": "array", "minItems": 1, "maxItems": 64, "uniqueItems": true, "items": map[string]any{"type": "integer", "minimum": 0, "maximum": 63}},
			"gap":              map[string]any{"type": "string", "maxLength": 12000, "description": "Required for incomplete criteria."},
			"uncertainty":      map[string]any{"type": "string", "maxLength": 12000, "description": "Required for uncertain criteria."},
		}}
	example := s.selfExample(completion)
	return map[string]any{
		"name": name, "description": description, "annotations": map[string]any{"readOnlyHint": false, "destructiveHint": false, "openWorldHint": false},
		"inputSchema": map[string]any{
			"type": "object", "additionalProperties": false,
			"properties": map[string]any{
				"task_id":     map[string]any{"type": "string", "const": s.taskID},
				"run_id":      map[string]any{"type": "string", "const": s.self.id},
				"attempt":     map[string]any{"type": "integer", "minimum": 1, "description": "Read the next attempt from capabilities for this tool."},
				"goal":        map[string]any{"type": "string", "minLength": 1, "maxLength": 16000, "description": "State the actual goal and include this task ID or an advertised goal anchor."},
				"evidence":    map[string]any{"type": "array", "minItems": 1, "maxItems": 64, "items": text},
				"assessments": map[string]any{"type": "array", "minItems": 1, "maxItems": 64, "items": judgment},
			},
			"required": []string{"task_id", "run_id", "attempt", "goal", "evidence", "assessments"}, "examples": []any{example},
		},
	}
}
func (s *llm2jevMCPServer) selfExample(completion bool) map[string]any {
	return map[string]any{"task_id": s.taskID, "run_id": s.self.id, "attempt": s.self.next(completion),
		"goal": s.defaultCompletionGoal(), "evidence": []string{"<observed result or artifact>"},
		"assessments": []selfJudgment{{Criterion: "<acceptance condition>", Verdict: "uncertain", Evidence: []int{0}, Uncertainty: "<remaining uncertainty>"}}}
}

func (s *llm2jevMCPServer) selfGoalBound(goal string) bool {
	for _, anchor := range append([]string{s.taskID}, s.goalAnchors...) {
		if goalContainsAnchor(goal, anchor) {
			return true
		}
	}
	return false
}

// Match the identity, including its boundaries, so a decision about MUL-42
// cannot be used to finish MUL-4. Accept punctuation and unspaced CJK text.
func goalContainsAnchor(goal, anchor string) bool {
	return anchor != "" && regexp.MustCompile("(?i)(^|[^a-z0-9_-])"+regexp.QuoteMeta(anchor)+"($|[^a-z0-9_-])").MatchString(goal)
}

func (s *llm2jevMCPServer) recordSelfAssessment(ctx context.Context, raw json.RawMessage, completion bool) ([]byte, error) {
	invalid := func(field, expected string) error { return &llm2jev.InputError{Field: field, Expected: expected} }
	var binding struct {
		TaskID  string `json:"task_id"`
		RunID   string `json:"run_id"`
		Attempt uint64 `json:"attempt"`
	}
	if err := json.Unmarshal(raw, &binding); err != nil {
		return nil, invalid("binding", "use the task, run and attempt from capabilities")
	}
	if binding.TaskID != s.taskID {
		return nil, errCompletionTaskMismatch
	}
	if binding.RunID != s.self.id {
		return nil, invalid("run_id", "refresh capabilities for this run")
	}
	sequence, ok := s.self.accept(completion, binding.Attempt, s.gate)
	if !ok {
		return nil, invalid("attempt", "refresh capabilities for the next attempt")
	}
	recorded := false
	defer func() {
		if completion && !recorded {
			s.gate.fail(sequence, "invalid_self_assessment")
		}
	}()
	var input selfInput
	if len(raw) > 256<<10 || strictJSON(raw, &input) != nil {
		return nil, invalid("assessments", "use the advertised schema within 256 KiB")
	}
	if !s.selfGoalBound(input.Goal) {
		return nil, errCompletionGoalMismatch
	}
	if len(input.Evidence) == 0 || len(input.Evidence) > 64 || len(input.Assessments) == 0 || len(input.Assessments) > 64 {
		return nil, invalid("assessments", "supply 1 to 64 observations and judgments")
	}
	for _, e := range input.Evidence {
		if strings.TrimSpace(e) == "" || len(e) > 12000 {
			return nil, invalid("evidence", "supply nonblank observations up to 12000 bytes")
		}
	}
	verdict := "satisfied"
	criteria := make([]string, 0, len(input.Assessments))
	seen := map[string]bool{}
	missing, uncertain := []string{}, []string{}
	for i, row := range input.Assessments {
		field := fmt.Sprintf("assessments[%d]", i)
		criterion := strings.TrimSpace(row.Criterion)
		if criterion == "" || seen[criterion] || len(row.Gap) > 12000 || len(row.Uncertainty) > 12000 {
			return nil, invalid(field, "provide a unique criterion with bounded details")
		}
		seen[criterion] = true
		criteria = append(criteria, criterion)
		if len(row.Evidence) == 0 || len(row.Evidence) > len(input.Evidence) {
			return nil, invalid(field+".evidence_indices", "cite at least one observation")
		}
		refs := map[int]bool{}
		for _, index := range row.Evidence {
			if index < 0 || index >= len(input.Evidence) || refs[index] {
				return nil, invalid(field+".evidence_indices", "use distinct zero-based indexes into evidence")
			}
			refs[index] = true
		}
		gap, doubt := strings.TrimSpace(row.Gap), strings.TrimSpace(row.Uncertainty)
		switch {
		case row.Verdict == "satisfied" && gap == "" && doubt == "":
		case row.Verdict == "incomplete" && gap != "":
			verdict = "incomplete"
			missing = append(missing, criterion)
		case row.Verdict == "uncertain" && doubt != "" && gap == "":
			if verdict == "satisfied" {
				verdict = "uncertain"
			}
			uncertain = append(uncertain, criterion)
		default:
			return nil, invalid(field+".verdict", "satisfied needs complete evidence, incomplete needs a gap, uncertain needs uncertainty")
		}
	}
	if err := llm2jev.ValidateCompletionRequest(llm2jev.CompletionRequest{Goal: input.Goal, Criteria: criteria, Evidence: input.Evidence}); err != nil {
		return nil, invalid("goal", "use a bounded goal, criteria and observations")
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if completion {
		s.gate.recordForAttemptWithDetails(sequence, input.TaskID, input.Goal, criteria, input.Evidence, verdict, selfAssessmentMode, false, nil, nil)
		recorded = true
	}
	return json.Marshal(map[string]any{"mode": selfAssessmentMode, "calibrated": false, "task_id": s.taskID, "run_id": s.self.id,
		"attempt": input.Attempt, "verdict": verdict, "assessments": input.Assessments, "missing": missing, "uncertain": uncertain,
		"reason_code": "agent_self_assessment", "next_attempt": s.self.next(completion)})
}
