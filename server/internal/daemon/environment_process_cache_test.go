package daemon

import (
	"context"
	"encoding/json"
	"log/slog"
	"os"
	"path/filepath"
	"testing"

	"github.com/multica-ai/multica/server/internal/daemon/repocache"
	"github.com/multica-ai/multica/server/internal/runtimeproc"
)

func TestStorageRemovesPublishedCacheThroughEnvironmentOwner(t *testing.T) {
	root := t.TempDir()
	cacheRoot := filepath.Join(root, reposDirName)
	bare := filepath.Join(cacheRoot, "ws", "demo.git")
	runGitForGC(t, "", "clone", "--bare", createGCGitRepo(t), bare)
	owner := &environmentProcessService{
		physical: &environmentPhysicalOwner{},
		daemon: &Daemon{
			cfg:       Config{WorkspacesRoot: root},
			repoCache: repocache.New(cacheRoot, slog.Default()),
		},
	}
	client, _, _ := newEnvironmentClientForService(t, func(cfg *runtimeproc.Config) {
		cfg.Capabilities = append(cfg.Capabilities, "cache.remove")
		cfg.DetachMutations = true
		cfg.Handler = func(ctx context.Context, request runtimeproc.Request) (json.RawMessage, *runtimeproc.Error) {
			// The fixture already owns a local cache, without a network callback.
			if request.Operation == "environment.bind" {
				return environmentOperationResult(struct{}{}, nil)
			}
			return owner.mutate(ctx, request)
		}
		cfg.ReadHandler = owner.read
	})
	d := New(Config{WorkspacesRoot: root, ProcessServices: []string{"environment"}}, slog.Default())
	client.daemon = d
	client.facts = &environmentFactCallback{address: "http://127.0.0.1:1"}
	d.environmentProcess = client

	check := func(preview bool, reason string) {
		t.Helper()
		result, err := d.CleanStorage(t.Context(), StorageCleanRequest{
			Mode: "repo_cache", TargetPaths: []string{bare}, DryRun: preview,
		})
		if err != nil || len(result.Items) != 1 {
			t.Fatalf("preview=%v: %+v, %v", preview, result, err)
		}
		item := result.Items[0]
		if item.Reason != reason || (item.Error != "") != (reason != "") ||
			item.Removed != (!preview && reason == "") || (result.TotalBytesReclaimed > 0) != (reason == "") {
			t.Fatalf("preview=%v, want reason %q, got %+v", preview, reason, result)
		}
		if _, err := os.Stat(bare); os.IsNotExist(err) != item.Removed {
			t.Fatalf("cache existence does not match removal: %+v, %v", item, err)
		}
	}

	// A clone without remote-tracking refs cannot prove the commit is safe.
	check(true, "unpublished_refs")
	check(false, "unpublished_refs")
	report, err := d.BuildStorageReport(t.Context(), StorageReportOptions{IncludeGit: true, Refresh: true})
	if err != nil || len(report.RepoCaches) != 1 || report.RepoCaches[0].SafeToRemove {
		t.Fatalf("unpublished cache counted as reclaimable: %+v, %v", report.RepoCaches, err)
	}
	runGitForGC(t, bare, "update-ref", "refs/remotes/origin/main", "HEAD")
	check(true, "")
	// A checkout created after preview must still win over deletion.
	work := filepath.Join(t.TempDir(), "checkout")
	runGitForGC(t, bare, "worktree", "add", "--detach", work, "HEAD")
	check(false, "active_worktrees")
	runGitForGC(t, bare, "worktree", "remove", work)
	check(false, "")
}

func TestEnvironmentCacheRemovalScopeProtectsOnlyResolvedRepo(t *testing.T) {
	root := t.TempDir()
	bare := filepath.Join(root, reposDirName, "ws", "demo.git")
	runGitForGC(t, "", "init", "--bare", bare)
	owner := &environmentProcessService{daemon: &Daemon{cfg: Config{WorkspacesRoot: root}}}
	resolve := func(path string) environmentMutationScope {
		t.Helper()
		scope, err := owner.resolveMutationScope(t.Context(), "cache.remove", marshalRaw(environmentCacheRemoval{Path: path}))
		if err != nil {
			t.Fatal(err)
		}
		return scope
	}
	scope := resolve(bare)
	if scope.Global || scope.WorkspaceID != "ws" || len(scope.Paths) != 1 ||
		!scope.conflicts(environmentMutationScope{Paths: []string{filepath.Join(scope.Paths[0], "objects")}}) ||
		scope.conflicts(environmentMutationScope{Paths: []string{t.TempDir()}}) {
		t.Fatalf("unexpected repository protection: %+v", scope)
	}
	if !resolve(t.TempDir()).Global || !resolve(bare+".missing").Global {
		t.Fatal("unresolved removal must retain broad protection")
	}
}
