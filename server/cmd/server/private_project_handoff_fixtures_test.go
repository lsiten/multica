package main

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/google/uuid"

	dbfx "github.com/multica-ai/multica/server/internal/testutil"
)

func (f *privateRouteFixture) e2eReport() string {
	return f.once("e2e-report", func() string {
		return f.fx.Insert(f.t, "workspace_e2e_run", dbfx.Cols{
			"id": uuid.NewString(), "workspace_id": f.fx.WorkspaceID, "task_id": f.issueRun(),
			"agent_id": f.shared.agentID, "runtime_id": f.shared.runtimeID,
			"status": "passed", "result": dbfx.Raw("'{}'::jsonb"),
		})
	})
}

func (f *privateRouteFixture) handoffReceipt(actor string, git bool) string {
	return f.once(fmt.Sprintf("handoff:%s:%t", actor, git), func() string {
		var repo string
		if git {
			repo = f.projectResource()
		}
		return f.fx.Insert(f.t, "workspace_handoff", dbfx.Cols{
			"id": uuid.NewString(), "workspace_id": f.fx.WorkspaceID, "actor_id": actor, "request_hash": "fixture",
			"source_binding": f.handoffSide(actor, "source", repo), "destination_binding": f.handoffSide(actor, "destination", repo),
			"state": "failed", "expires_at": dbfx.Raw("now() + interval '1 minute'"),
		})
	})
}

func (f *privateRouteFixture) handoffSide(actor, side, repo string) string {
	daemon := uuid.NewString()
	root := "/workspace-handoff-fixture/" + side
	runtimeID := f.fx.Runtime(f.t, "Private handoff "+side, dbfx.Cols{
		"owner_id": actor, "daemon_id": daemon, "runtime_mode": "local", "status": "online",
	})
	resource := f.fx.Insert(f.t, "project_resource", dbfx.Cols{
		"workspace_id": f.fx.WorkspaceID, "project_id": f.projectID, "resource_type": "local_directory",
		"resource_ref": fmt.Sprintf(`{"local_path":%q,"daemon_id":%q}`, root, daemon),
	})
	identity := strings.Join([]string{f.fx.WorkspaceID, actor, "daemon:" + daemon, "project_resource", resource, root}, "\x00")
	binding := map[string]any{
		"endpoint":    map[string]string{"runtime_id": runtimeID, "project_resource_id": resource, "path": root},
		"resource_id": resource, "directory_key": fmt.Sprintf("%x", sha256.Sum256([]byte(identity))),
		"path": root, "directory_root": root, "daemon_id": daemon,
	}
	if repo != "" {
		binding["kind"] = "git"
		binding["git"] = map[string]string{
			"base_oid": strings.Repeat("a", 40), "head_oid": strings.Repeat("b", 40),
			"project_id": f.projectID, "repository_resource_id": repo, "repo_url": "https://github.com/multica-ai/probe",
		}
	}
	raw, err := json.Marshal(binding)
	if err != nil {
		f.t.Fatal(err)
	}
	return string(raw)
}
