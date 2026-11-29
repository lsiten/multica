package daemon

import (
	"context"
	"encoding/json"
	"net/http"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/pkg/protocol"
)

func TestLocalReviewRelayFastMetadataContinuesAfterExpiredReport(t *testing.T) {
	const runtimeID = "runtime"
	_, project := workspacePagingFixture(t, 100)
	project.ID, project.ClaimToken, project.CancellationSupported = "expired-list", "expired", true
	repo := createWorktreeTestRepo(t)
	git := project
	git.ID, git.ClaimToken, git.Action, git.Path = "git", "git-claim", "branches", repo
	git.Scope = "checkout"
	var task protocol.LocalReviewCommand
	var mu sync.Mutex
	claims := 0
	var statuses []string
	var reports []string
	results := map[string]protocol.LocalReviewResult{}
	commands := []*protocol.LocalReviewCommand{&project, &task, &git}
	d := newGCTestDaemon(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		const prefix = "/api/daemon/runtimes/" + runtimeID + "/local-reviews/relay/"
		mu.Lock()
		defer mu.Unlock()
		path := strings.TrimPrefix(r.URL.Path, prefix)
		w.Header().Set("Content-Type", "application/json")
		switch {
		case path == "claim":
			if claims >= len(commands) {
				t.Error("unexpected additional claim")
				return
			}
			reply := protocol.LocalReviewClaim{Command: commands[claims], HasMore: claims+1 < len(commands)}
			claims++
			if err := json.NewEncoder(w).Encode(reply); err != nil {
				t.Error(err)
			}
		case strings.HasSuffix(path, "/status"):
			statuses = append(statuses, path)
			if _, err := w.Write([]byte(`{"active":true}`)); err != nil {
				t.Error(err)
			}
		case strings.HasSuffix(path, "/result"):
			reports = append(reports, path)
			var result protocol.LocalReviewResult
			if err := json.NewDecoder(r.Body).Decode(&result); err != nil {
				t.Error(err)
			}
			results[path] = result
			if path == project.ID+"/result" {
				http.Error(w, "review request expired or is not owned by runtime", http.StatusGone)
				return
			}
			w.WriteHeader(http.StatusNoContent)
		default:
			t.Errorf("unexpected request %q", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	d.runtimeIndex = map[string]Runtime{runtimeID: {ID: runtimeID}}
	task = project
	task.ID, task.ClaimToken, task.TaskID, task.ProjectResourceID = "task-list", "task-claim", "task1", ""
	task.WorkspaceID = "ws1"
	taskRoot := createTaskDir(t, d.cfg.WorkspacesRoot, task.WorkspaceID, task.TaskID, nil)
	task.Path = filepath.Join(taskRoot, "workdir", "repo")
	worktreeTestGit(t, createWorktreeTestRepo(t), "worktree", "add", "-b", "task", task.Path)
	workspacePagingWrite(t, task.Path, "task.txt", "task")

	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	start := time.Now()
	d.claimLocalReviews(ctx, runtimeID, nil)
	elapsed := time.Since(start)

	mu.Lock()
	defer mu.Unlock()
	if claims != len(commands) || len(statuses) != 0 ||
		!slices.Equal(reports, []string{"expired-list/result", "task-list/result", "git/result"}) {
		t.Fatalf("relay took %s: claims=%d statuses=%v reports=%v", elapsed, claims, statuses, reports)
	}
	for _, tc := range []struct {
		id, token, first string
		count            int
	}{
		{project.ID, project.ClaimToken, "00000.txt", 100},
		{task.ID, task.ClaimToken, "task.txt", 1},
	} {
		result := results[tc.id+"/result"]
		var page workspaceDirectoryPage
		if err := json.Unmarshal(result.Page, &page); err != nil || result.Error != "" || result.ClaimToken != tc.token ||
			len(page.Entries) != tc.count || page.Entries[0].Path != tc.first {
			t.Fatalf("list %q did not execute: entries=%v error=%q decode=%v", tc.id, page.Entries, result.Error, err)
		}
	}
	if result := results[git.ID+"/result"]; result.Error != "" || result.ClaimToken != git.ClaimToken ||
		!slices.Equal(result.Branches, []string{"refs/heads/main"}) {
		t.Fatalf("Git did not execute after the expired list: %+v", result)
	}
	t.Logf("elapsed=%s claims=%d status_posts=%d reports=%v; first report returned 410; task listing and Git executed", elapsed, claims, len(statuses), reports)
}

func TestLocalReviewRelayCancelsAbandonedReadWaitingForDirectory(t *testing.T) {
	d, command := workspacePagingFixture(t, 1)
	command.ID, command.ClaimToken, command.CancellationSupported = "abandoned-list", "abandoned", true
	const prefix = "/api/daemon/runtimes/runtime/local-reviews/relay/"
	var mu sync.Mutex
	var claimedAt time.Time
	var observed []string
	var delay time.Duration
	server := newGCTestDaemon(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		observed = append(observed, r.URL.Path)
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case prefix + "claim":
			if err := json.NewEncoder(w).Encode(protocol.LocalReviewClaim{Command: &command}); err != nil {
				t.Error(err)
			}
			claimedAt = time.Now()
		case prefix + command.ID + "/status":
			delay = time.Since(claimedAt)
			var request protocol.LocalReviewStatusRequest
			if err := json.NewDecoder(r.Body).Decode(&request); err != nil || request.ClaimToken != command.ClaimToken {
				t.Error("abandoned read's probe had the wrong claim token")
			}
			if _, err := w.Write([]byte(`{"active":false}`)); err != nil {
				t.Error(err)
			}
		default:
			t.Errorf("unexpected request %q", r.URL.Path)
		}
	}))
	d.client = server.client
	budget := d.workspaceDirectoryCache.scanBudget()
	if err := budget.Acquire(t.Context(), workspaceDirectoryParallelScans); err != nil {
		t.Fatal(err)
	}
	defer budget.Release(workspaceDirectoryParallelScans)

	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	start := time.Now()
	d.claimLocalReviews(ctx, command.RuntimeID, nil)
	elapsed := time.Since(start)

	mu.Lock()
	defer mu.Unlock()
	if ctx.Err() != nil || delay < 900*time.Millisecond || !slices.Equal(observed, []string{prefix + "claim", prefix + command.ID + "/status"}) {
		t.Fatalf("abandoned read: context=%v probe delay=%s elapsed=%s requests=%v", ctx.Err(), delay, elapsed, observed)
	}
	t.Logf("first status after %s; abandoned read returned after %s while directory scan capacity remained occupied; no result POST", delay, elapsed)
}

func TestLocalReviewRelayRetriesTransientResultReport(t *testing.T) {
	const path = "/api/daemon/runtimes/runtime/local-reviews/relay/review/result"
	var attempts atomic.Int32
	d := newGCTestDaemon(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var result protocol.LocalReviewResult
		if r.URL.Path != path || json.NewDecoder(r.Body).Decode(&result) != nil || result.ClaimToken != "live-claim" {
			t.Errorf("invalid result report at %s", r.URL.Path)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if attempts.Add(1) == 1 {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
	defer cancel()
	d.reportLocalReview(ctx, path, "review", protocol.LocalReviewResult{ClaimToken: "live-claim"})
	if got := attempts.Load(); got != 2 || ctx.Err() != nil {
		t.Fatalf("transient result report: attempts=%d context=%v", got, ctx.Err())
	}
	t.Log("live claim result returned 503 once, then was acknowledged on the retry")
}
