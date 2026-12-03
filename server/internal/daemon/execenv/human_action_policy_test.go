package execenv

import (
	"strings"
	"testing"
)

func TestIssueHandoffFollowsFinalStatus(t *testing.T) {
	for _, ctx := range []TaskContextForEnv{
		{IssueID: "issue-a"},
		{IssueID: "issue-a", HasProjectWorkflow: true},
		{IssueID: "issue-a", HasProjectWorkflow: true, ProjectWorkflowStatusMap: true},
		{IssueID: "issue-a", IsSquadLeader: true},
	} {
		brief := buildMetaSkillContent("codex", ctx)
		const command = "multica issue next-step <issue>"
		statusStep := strings.Index(brief, "\n5. ")
		if statusStep < 0 || strings.Count(brief, command) != 1 || statusStep > strings.Index(brief, command) {
			t.Errorf("expected one issue handoff after the final status step")
		}
		if ctx.IsSquadLeader {
			skip := strings.Index(brief, "skip steps 4–6")
			if skip < 0 || skip >= statusStep {
				t.Error("the squad no_action exit must skip the closing steps, including the handoff")
			}
		}
	}
}

func TestRuntimeBriefScopesHandoffToActualRunKind(t *testing.T) {
	for _, tc := range []struct {
		name  string
		ctx   TaskContextForEnv
		issue bool
	}{
		{"issue", TaskContextForEnv{IssueID: "issue-a"}, true},
		{"chat", TaskContextForEnv{ChatSessionID: "chat-a"}, false},
		{"quick-create", TaskContextForEnv{QuickCreatePrompt: "create"}, false},
		{"automation", TaskContextForEnv{AutopilotRunID: "auto-a"}, false},
		{"human-followup", TaskContextForEnv{HumanFollowupPrompt: "follow up"}, false},
		{"supervision", TaskContextForEnv{ProjectSupervisionPrompt: "review"}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			brief := buildMetaSkillContent("codex", tc.ctx)
			if got := strings.Contains(brief, "multica issue next-step <issue>"); got != tc.issue {
				t.Errorf("issue handoff command present=%v, want %v", got, tc.issue)
			}
		})
	}
}
