package execenv

import (
	"context"
	"fmt"
	"path/filepath"
	"time"
)

// ProtectSharedLocalDirectory installs only a task-neutral CLI guard. Its
// release belongs to the last shared user, not any individual run's cleanup.
func ProtectSharedLocalDirectory(parent context.Context, path string) (func() error, error) {
	ctx, cancel := context.WithTimeout(parent, time.Minute)
	defer cancel()
	lease, err := UseSharedDirectory(ctx, path)
	if err != nil {
		return nil, err
	}
	return func() error {
		ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
		defer cancel()
		return lease.Finish(ctx, nil)
	}, nil
}

// InjectIsolatedRuntimeConfig exposes per-run instructions without editing
// the shared checkout's native instruction files.
func InjectIsolatedRuntimeConfig(contextDir, provider string, ctx TaskContextForEnv) (string, error) {
	brief, err := InjectRuntimeConfig(contextDir, provider, ctx)
	skills := skillsDirPath(contextDir, provider)
	switch provider {
	case "codex":
		skills = filepath.Join(filepath.Dir(contextDir), codexHomeDirName, "skills")
	case "hermes":
		skills = filepath.Join(filepath.Dir(contextDir), "hermes-home", "skills")
	case "qwenpaw":
		skills = filepath.Join(filepath.Dir(contextDir), "qwenpaw-workspace", "skills")
	}
	brief += fmt.Sprintf("\n## Task context locations\n\nThis run's context files are under %q, separate from the code working directory.\n", contextDir)
	if ctx.showsExecutionResources() && (ctx.ProjectID != "" || len(ctx.ProjectResources) > 0) {
		brief += fmt.Sprintf("Read project resources at %q when needed.\n", filepath.Join(contextDir, ".multica", "project", "resources.json"))
	}
	if len(ctx.AgentSkills) > 0 {
		brief += fmt.Sprintf("Per-run skills may not be discovered from the shared code directory. Open SKILL.md under %q only for the skill the member selected or one whose description matches this task. Read its supporting files as needed.\n", skills)
	}
	return brief, err
}
