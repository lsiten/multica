package execenv

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestProjectSupervisionBriefHasBoundedActionsOnly(t *testing.T) {
	const projectRepo = "https://github.com/example/supervised-repo"
	const workspaceRepo = "https://github.com/example/workspace-repo"
	ctx := TaskContextForEnv{
		ProjectID: "project-id", ProjectTitle: "Project", ProjectSupervisionPrompt: "Resolve ready work",
		Repos:            []RepoContextForEnv{{URL: workspaceRepo}},
		ProjectResources: []ProjectResourceForEnv{{ResourceType: "github_repo", ResourceRef: json.RawMessage(`{"url":"` + projectRepo + `"}`)}},
	}
	if classifyTask(ctx) != kindProjectSupervision || classifyTask(ctx).hasIssueContext() {
		t.Fatal("supervision classified as an issue")
	}
	brief := buildMetaSkillContent("claude", ctx)
	for _, required := range []string{"project supervision get", "project supervision apply", "project supervision report", "never poll or sleep"} {
		if !strings.Contains(brief, required) {
			t.Fatalf("brief missing %q", required)
		}
	}
	for _, forbidden := range []string{"multica issue create", "multica issue assign", "multica issue status", "Sub-issue Creation", "multica repo checkout", projectRepo, workspaceRepo} {
		if strings.Contains(brief, forbidden) {
			t.Fatalf("brief advertises %q", forbidden)
		}
	}
}
