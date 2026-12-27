package daemon

import (
	"context"
	"log/slog"
	"os"
	"path/filepath"
	"testing"

	"github.com/multica-ai/multica/server/internal/daemon/execenv"
)

func TestStorageDeleteWithoutForcePreservesNestedGitWork(t *testing.T) {
	for _, location := range []string{"clean-control", "ignored-nested", "wrapper"} {
		t.Run(location, func(t *testing.T) {
			ctx := context.Background()
			root := t.TempDir()
			d := New(Config{WorkspacesRoot: root}, slog.Default())
			t.Cleanup(func() { d.trash.DrainOnce(ctx) })
			taskDir := createTaskDir(t, root, "ws1", "task1", nil)
			repo := filepath.Join(taskDir, "workdir", "repo")
			if location == "wrapper" {
				repo = filepath.Join(taskDir, "workdir", "wrapper", "repo")
			}
			if err := os.MkdirAll(filepath.Dir(repo), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.Rename(createGCGitRepo(t), repo); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(repo, ".gitignore"), []byte("nested/\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			runGitForGC(t, repo, "add", ".gitignore")
			runGitForGC(t, repo, "-c", "commit.gpgsign=false", "commit", "-m", "ignore nested checkout")
			remote := filepath.Join(t.TempDir(), "remote.git")
			runGitForGC(t, "", "init", "--bare", remote)
			runGitForGC(t, repo, "remote", "add", "origin", remote)
			runGitForGC(t, repo, "push", "-u", "origin", "main")
			work := repo
			if location == "ignored-nested" {
				work = filepath.Join(repo, "nested")
				if err := os.Rename(createGCGitRepo(t), work); err != nil {
					t.Fatal(err)
				}
			}
			file := filepath.Join(work, "README.md")
			if location != "clean-control" {
				if err := os.WriteFile(file, []byte("unfinished local work\n"), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			preview, err := d.CleanStorage(ctx, StorageCleanRequest{Mode: "delete", TargetPaths: []string{taskDir}, DryRun: true})
			if err != nil {
				t.Fatal(err)
			}
			if location != "clean-control" && preview.Skipped != 1 {
				t.Errorf("non-force preview accepts unsafe directory: %+v", preview)
			}
			result, err := d.CleanStorage(ctx, StorageCleanRequest{Mode: "delete", TargetPaths: []string{taskDir}})
			if err != nil {
				t.Fatal(err)
			}
			if location == "clean-control" {
				if result.TotalItems != 1 {
					t.Fatalf("clean control not removed: %+v", result)
				}
				return
			}
			if got, err := os.ReadFile(file); err != nil || string(got) != "unfinished local work\n" {
				t.Errorf("non-force deletion lost local work: %q (%v); response=%+v", got, err, result)
			}
		})
	}
}

func TestStorageUnknownStateIsNotForceDeletable(t *testing.T) {
	for _, reason := range []string{"git_state_unknown", "unowned_directory"} {
		t.Run(reason, func(t *testing.T) {
			root := t.TempDir()
			d := New(Config{WorkspacesRoot: root}, slog.Default())
			task := createTaskDir(t, root, "ws", "task", nil)
			if reason == "unowned_directory" {
				if err := os.Remove(filepath.Join(task, ".task_owner")); err != nil {
					t.Fatal(err)
				}
			} else {
				work := filepath.Join(task, "worktree")
				if err := os.Mkdir(work, 0o700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(work, ".git"), []byte("gitdir: missing\n"), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			report, err := d.BuildStorageReport(t.Context(), StorageReportOptions{IncludeGit: true})
			if err != nil || len(report.Tasks) != 1 || report.Tasks[0].ProtectionReason != reason || report.Tasks[0].SafeToDelete {
				t.Fatalf("unexpected protection: %+v, %v", report.Tasks, err)
			}
			for _, preview := range []bool{true, false} {
				result, err := d.CleanStorage(t.Context(), StorageCleanRequest{
					Mode: "delete", TargetPaths: []string{task}, DryRun: preview, Force: true,
				})
				if err != nil || result.Skipped != 1 || result.Items[0].Reason != reason || result.TotalBytesReclaimed != 0 {
					t.Fatalf("preview=%t: %+v, %v", preview, result, err)
				}
				if _, err := os.Stat(task); err != nil {
					t.Fatal(err)
				}
			}
		})
	}
}

func TestStorageDeleteProtectsSharedDirectory(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	t.Setenv("XDG_CACHE_HOME", t.TempDir())
	t.Setenv("LOCALAPPDATA", t.TempDir())
	ctx := t.Context()
	root := t.TempDir()
	d := New(Config{WorkspacesRoot: root}, slog.Default())
	task := createTaskDir(t, root, "ws", "task", nil)
	path := filepath.Join(task, "worktree")
	if err := os.Mkdir(path, 0o700); err != nil {
		t.Fatal(err)
	}
	lease, err := execenv.UseSharedDirectoryForTask(ctx, path, execenv.SharedWorktreeDelivery{
		TaskID: "task", Namespace: "test", WorkDir: path, Branch: "topic",
	})
	if err != nil {
		t.Fatal(err)
	}
	defer lease.ReleaseUnsettled()

	check := func(reason string, active bool) {
		t.Helper()
		report, err := d.BuildStorageReport(ctx, StorageReportOptions{Refresh: true, IncludeGit: true})
		if err != nil || len(report.Tasks) != 1 {
			t.Fatalf("storage report: %v %+v", err, report.Tasks)
		}
		row := report.Tasks[0]
		if row.ProtectionReason != reason || row.IsActive != active || row.SafeToDelete || report.SafeReclaimableBytes != 0 {
			t.Fatalf("expected %q protection, got %+v", reason, row)
		}
		for _, action := range []struct {
			mode  string
			force bool
		}{{"delete", false}, {"delete", true}, {"artifacts", false}} {
			for _, preview := range []bool{true, false} {
				result, err := d.CleanStorage(ctx, StorageCleanRequest{
					Mode: action.mode, TargetPaths: []string{task}, Force: action.force, DryRun: preview,
				})
				if err != nil || result.Skipped != 1 || result.TotalBytesReclaimed != 0 || len(result.Items) != 1 ||
					result.Items[0].Removed || result.Items[0].Reason != reason || result.Items[0].Error == "" {
					t.Fatalf("action=%+v preview=%v: expected %q, got %+v (%v)", action, preview, reason, result, err)
				}
			}
		}
		if _, err := os.Stat(path); err != nil {
			t.Fatalf("protected worktree was removed: %v", err)
		}
	}
	check("active_task_protected", true)
	if err := lease.Finish(ctx, nil); err != nil {
		t.Fatal(err)
	}
	check("pending_delivery", false)
}

func TestStorageCleanupRespectsExternalRootClaim(t *testing.T) {
	ctx := t.Context()
	root := t.TempDir()
	patterns := []string{"node_modules"}
	d := New(Config{WorkspacesRoot: root, GCArtifactPatterns: patterns}, slog.Default())
	t.Cleanup(func() { d.trash.DrainOnce(context.Background()) })
	task := createTaskDir(t, root, "ws", "task", nil)
	file := filepath.Join(task, "workdir", "node_modules", "dep.js")
	writeFile(t, file, 8192)
	ws, err := os.OpenRoot(root)
	if err != nil {
		t.Fatal(err)
	}
	defer ws.Close()
	claim, _, err := execenv.LockEnvRootForReuse(ws, filepath.Join("ws", "task"), task)
	if err != nil || claim == nil {
		t.Fatalf("claim: %v", err)
	}
	defer claim.Release()
	for _, preview := range []bool{true, false} {
		for _, mode := range []string{"delete", "artifacts"} {
			res, err := d.CleanStorage(ctx, StorageCleanRequest{Mode: mode, TargetPaths: []string{task}, DryRun: preview, Force: true})
			if err != nil || res.Skipped != 1 || res.Items[0].Reason != "active_task_protected" {
				t.Fatalf("%s preview=%v: %+v %v", mode, preview, res, err)
			}
		}
		report := d.RunManualGC(ctx, ManualGCOptions{ArtifactsOnly: true, DryRun: preview})
		if report.TotalItems != 0 || report.SkippedActive != 1 {
			t.Fatalf("bulk cleanup ignored root claim: %+v", report)
		}
		rc := newGCRunContext(preview, 1, &ManualGCReport{})
		if n := d.evictQuotaArtifacts(ctx, task, newArtifactMatcher(patterns, nil), rc, nil); n != 0 {
			t.Fatalf("quota cleanup counted %d bytes from a busy directory", n)
		}
		if _, err := os.Stat(file); err != nil {
			t.Fatalf("protected file lost: %v", err)
		}
	}
	claim.Release()
	res, err := d.CleanStorage(ctx, StorageCleanRequest{Mode: "artifacts", TargetPaths: []string{task}})
	if err != nil || res.TotalItems != 1 || res.TotalBytesReclaimed != 8192 {
		t.Fatalf("idle cache was not reclaimed: %+v %v", res, err)
	}
}
