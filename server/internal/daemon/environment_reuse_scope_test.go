package daemon

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/multica-ai/multica/server/internal/daemon/execenv"
)

func TestManagedWorkdirReuseRequiresSameProjectSquadRuntimeAndRepositoryScope(t *testing.T) {
	for _, change := range []string{"same", "agent", "project", "squad", "runtime", "repository", "legacy"} {
		t.Run(change, func(t *testing.T) {
			root := t.TempDir()
			workdir := filepath.Join(root, "ws-leader", "12345678", "workdir")
			writeLeaderTaskMarker(t, workdir, "agent-leader", "issue-leader")
			writeLeaderManagedEnvProvenance(t, workdir, "ws-leader", "issue-leader", "agent-leader")
			task := leaderReuseTestTask("followup")
			task.PriorWorkDir = workdir
			switch change {
			case "agent":
				task.AgentID = "other"
			case "project":
				task.ProjectID = "other"
			case "squad":
				task.SquadID = "other"
			case "runtime":
				task.RuntimeID = "other"
			case "repository":
				task.Repos = []RepoData{{URL: "https://example.test/other"}}
			case "legacy":
				if err := os.WriteFile(filepath.Join(filepath.Dir(workdir), ".managed_env.json"), []byte(`{"managed_by":"`+execenv.ManagedEnvProvenanceManagedBy+`","workspace_id":"ws-leader","agent_id":"agent-leader","issue_id":"issue-leader"}`), 0600); err != nil {
					t.Fatal(err)
				}
			}
			_, reusable := shouldReusePriorWorkdir(task, nil, root)
			if reusable != (change == "same") {
				t.Fatalf("%s reuse=%v", change, reusable)
			}
		})
	}
}

func TestAutomationRunsReuseCodeOnlyWithinTheirWorkline(t *testing.T) {
	d, argsFile, cleanup := newLeaderReuseTestDaemon(t)
	defer cleanup()
	first := leaderReuseTestTask("task-first")
	first.IssueID, first.IsLeaderTask = "", false
	first.AutopilotID, first.AutopilotRunID = "automation", "run-first"
	result, err := d.runTask(context.Background(), first, "claude", 0, d.logger)
	if err != nil {
		t.Fatal(err)
	}
	writeLifecycleFile(t, filepath.Join(result.WorkDir, "code.txt"), "carry code")
	writeLifecycleFile(t, filepath.Join(result.EnvRoot, "multica-config", "retained-config"), "previous task configuration")
	second := first
	second.ID, second.AutopilotRunID, second.PriorWorkDir = "task-second", "run-second", result.WorkDir
	resumed, err := d.runTask(context.Background(), second, "claude", 0, d.logger)
	if err != nil || !sameDir(t, resumed.WorkDir, result.WorkDir) {
		t.Fatalf("automation workdir was not reused: %+v %v", resumed, err)
	}
	if sameDir(t, resumed.EnvRoot, result.EnvRoot) || !sameDir(t, resumed.CodeRoot, result.EnvRoot) {
		t.Fatalf("per-run configuration was not isolated from reused code: %+v", resumed)
	}
	if data, err := os.ReadFile(filepath.Join(result.EnvRoot, "multica-config", "retained-config")); err != nil || string(data) != "previous task configuration" {
		t.Fatalf("prior task configuration changed: %q %v", data, err)
	}
	if data, err := os.ReadFile(filepath.Join(resumed.WorkDir, "code.txt")); err != nil || string(data) != "carry code" {
		t.Fatalf("automation code lost: %q %v", data, err)
	}
	args, err := os.ReadFile(argsFile)
	if err != nil || strings.Contains(string(args), "--resume") {
		t.Fatalf("separate automation run inherited a provider session: %s %v", args, err)
	}
	second.ID, second.AutopilotID = "task-other", "other-automation"
	other, err := d.runTask(context.Background(), second, "claude", 0, d.logger)
	if err != nil || sameDir(t, other.WorkDir, result.WorkDir) {
		t.Fatalf("automation worklines crossed: %+v %v", other, err)
	}
}

func TestChatCoordinationDoesNotReuseFormerExecutionWorkdir(t *testing.T) {
	d, _, cleanup := newLeaderReuseTestDaemon(t)
	t.Cleanup(cleanup)
	task := leaderReuseTestTask("code-chat")
	task.IssueID, task.IsLeaderTask, task.ChatSessionID = "", false, "project-chat"
	execution, err := d.runTask(t.Context(), task, "claude", 0, d.logger)
	if err != nil {
		t.Fatal(err)
	}
	writeLifecycleFile(t, filepath.Join(execution.WorkDir, "code.txt"), "original code")

	task.ID, task.PriorWorkDir = "coordination-chat", execution.WorkDir
	task.Agent.CoordinatesChatWork = true
	coordination, err := d.runTask(t.Context(), task, "claude", 0, d.logger)
	if err != nil {
		t.Fatal(err)
	}
	if sameDir(t, coordination.WorkDir, execution.WorkDir) {
		t.Fatal("coordination reused the previous execution directory")
	}

	task.ID, task.PriorWorkDir = "coordination-followup", coordination.WorkDir
	next, err := d.runTask(t.Context(), task, "claude", 0, d.logger)
	if err != nil || !sameDir(t, next.WorkDir, coordination.WorkDir) {
		t.Fatalf("matching coordination workline did not continue: %+v %v", next, err)
	}
}

func TestDocWorklineSurvivesPhysicalSelection(t *testing.T) {
	task := leaderReuseTestTask("doc-run")
	task.IssueID, task.IsLeaderTask, task.DocID = "", false, "discussion-doc"
	input, err := physicalInputForTask(task, task.Agent.Name)
	if err != nil {
		t.Fatal(err)
	}
	selected := physicalTaskForSelection(environmentPhysicalSelection{Physical: input})
	scope, err := managedScopeForTask(selected)
	if err != nil {
		t.Fatal(err)
	}
	if !hasManagedWorkline(selected) || input.DocID != task.DocID || selected.DocID != task.DocID || scope.DocID != task.DocID {
		t.Fatal("document identity was lost between allocation, selection and discovery")
	}
	params := localWorktreeParamsForTask(selected, &localDirectoryAssignment{AbsPath: t.TempDir()}, t.TempDir())
	if input.ConversationID != task.DocID || params.ConversationID != input.ConversationID || params.ConversationKey != input.ConversationKey || !strings.HasPrefix(params.ConversationKey, "doc-") {
		t.Fatalf("physical selection and local reuse disagree on document branch: %+v", params)
	}
}

func TestDocDiscussionLocalWorktreeIsScopedToTheDocument(t *testing.T) {
	d, _, cleanup := newLeaderReuseTestDaemon(t)
	defer cleanup()
	d.cfg.DaemonID = "doc-worktree"
	d.localPathLocks = NewLocalPathLocker()
	repo := createWorktreeTestRepo(t)
	task := makeLocalWorktreeTask(d.cfg.DaemonID, repo, "doc-first", "", "", "doc-agent", nil)
	task.DocID = "doc-one"
	first, err := d.runTask(t.Context(), task, "claude", 0, d.logger)
	if err != nil {
		t.Fatal(err)
	}
	writeLifecycleFile(t, filepath.Join(first.WorkDir, "delivery.txt"), "first document")
	worktreeTestGit(t, first.WorkDir, "add", "delivery.txt")
	worktreeTestGit(t, first.WorkDir, "commit", "-m", "first delivery")
	task.ID, task.PriorWorkDir = "doc-second", first.WorkDir
	second, err := d.runTask(t.Context(), task, "claude", 0, d.logger)
	if err != nil || !sameDir(t, first.WorkDir, second.WorkDir) || sameDir(t, first.EnvRoot, second.EnvRoot) {
		t.Fatalf("document continuation lost the checkout or shared run config: %+v %v", second, err)
	}
	task.ID, task.DocID = "doc-third", "doc-two"
	other, err := d.runTask(t.Context(), task, "claude", 0, d.logger)
	if err != nil || sameDir(t, first.WorkDir, other.WorkDir) {
		t.Fatalf("different documents shared a checkout: %+v %v", other, err)
	}
	if _, err := os.Stat(filepath.Join(other.WorkDir, "delivery.txt")); !os.IsNotExist(err) {
		t.Fatalf("other document inherited the first delivery: %v", err)
	}
}
