package daemon

import (
	"context"
	"encoding/json"
	"net/http"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/pkg/protocol"
)

func TestLocalReviewWakeClaimsQueuedWorkBeforePolling(t *testing.T) {
	const base = "/api/daemon/runtimes/target/local-reviews/relay"
	var claims atomic.Int32
	results := make(chan string, 2)
	d := newGCTestDaemon(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case base + "/claim":
			number := claims.Add(1)
			claim := protocol.LocalReviewClaim{}
			if number <= 2 {
				id := "first"
				if number == 2 {
					id = "second"
				}
				claim.Command = &protocol.LocalReviewCommand{
					ID: id, RuntimeID: "target", ClaimToken: id, Action: "stage",
				}
				claim.HasMore = number == 1
			}
			if err := json.NewEncoder(w).Encode(claim); err != nil {
				t.Error(err)
			}
		case base + "/first/result", base + "/second/result":
			var result protocol.LocalReviewResult
			if err := json.NewDecoder(r.Body).Decode(&result); err != nil {
				t.Error(err)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			w.WriteHeader(http.StatusNoContent)
			results <- result.ClaimToken
		default:
			t.Errorf("unexpected relay request %s", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	d.runtimeIndex = map[string]Runtime{"target": {ID: "target"}, "other": {ID: "other"}}
	d.localReviewWake = make(chan struct{}, 1)
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	done := make(chan struct{})
	go func() {
		defer close(done)
		d.localReviewLoop(ctx)
	}()
	defer func() {
		cancel()
		<-done
	}()

	d.handlePendingWorkHint("target", protocol.PendingWorkKindLocalReview)
	for _, want := range []string{"first", "second"} {
		select {
		case got := <-results:
			if got != want {
				t.Fatalf("want %s result, got %s", want, got)
			}
		case <-ctx.Done():
			t.Fatalf("runtime did not report %s before the polling interval", want)
		}
	}
	cancel()
	<-done
	if got := claims.Load(); got != 2 {
		t.Fatalf("want exactly two claims, got %d", got)
	}
}

func TestLocalReviewWakeKeepsOtherRuntimesResponsiveDuringBlockedReport(t *testing.T) {
	d, fast := workspacePagingFixture(t, 1)
	fast.ID, fast.ClaimToken = "directory", "directory"
	const slow = "slow-runtime"
	d.runtimeIndex[slow] = Runtime{ID: slow}
	d.localReviewWake = make(chan struct{}, 1)
	slowBase := "/api/daemon/runtimes/" + slow + "/local-reviews/relay"
	fastBase := "/api/daemon/runtimes/" + fast.RuntimeID + "/local-reviews/relay"
	var slowClaims atomic.Int32
	reporting := make(chan struct{})
	release := make(chan struct{})
	releaseReport := sync.OnceFunc(func() { close(release) })
	nextClaim := make(chan struct{})
	directory := make(chan protocol.LocalReviewResult, 1)
	apiFixture := newGCTestDaemon(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case slowBase + "/claim":
			switch slowClaims.Add(1) {
			case 1:
				command := protocol.LocalReviewCommand{ID: "blocked", RuntimeID: slow, ClaimToken: "blocked", Action: "stage"}
				if err := json.NewEncoder(w).Encode(protocol.LocalReviewClaim{Command: &command}); err != nil {
					t.Error(err)
				}
			case 2:
				close(nextClaim)
				if err := json.NewEncoder(w).Encode(protocol.LocalReviewClaim{}); err != nil {
					t.Error(err)
				}
			default:
				t.Error("unexpected duplicate slow-runtime claim")
			}
		case slowBase + "/blocked/result":
			close(reporting)
			select {
			case <-release:
				w.WriteHeader(http.StatusNoContent)
			case <-r.Context().Done():
			}
		case fastBase + "/claim":
			if err := json.NewEncoder(w).Encode(protocol.LocalReviewClaim{Command: &fast}); err != nil {
				t.Error(err)
			}
		case fastBase + "/directory/result":
			var result protocol.LocalReviewResult
			if err := json.NewDecoder(r.Body).Decode(&result); err != nil {
				t.Error(err)
			}
			w.WriteHeader(http.StatusNoContent)
			directory <- result
		default:
			t.Errorf("unexpected relay request %s", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	d.client = apiFixture.client
	d.logger = apiFixture.logger
	ctx, cancel := context.WithTimeout(t.Context(), 4*time.Second)
	done := make(chan struct{})
	go func() {
		defer close(done)
		d.localReviewLoop(ctx)
	}()
	defer func() {
		releaseReport()
		cancel()
		<-done
	}()

	d.handlePendingWorkHint(slow, protocol.PendingWorkKindLocalReview)
	select {
	case <-reporting:
	case <-ctx.Done():
		t.Fatal("slow runtime never reached its result report")
	}
	d.handlePendingWorkHint(slow, protocol.PendingWorkKindLocalReview)
	start := time.Now()
	d.handlePendingWorkHint(fast.RuntimeID, protocol.PendingWorkKindLocalReview)
	select {
	case result := <-directory:
		var page workspaceDirectoryPage
		err := json.Unmarshal(result.Page, &page)
		if err != nil || result.Error != "" || len(page.Entries) != 1 || page.Entries[0].Path != "00000.txt" {
			t.Fatalf("unexpected directory result: %+v, decode %v", result, err)
		}
	case <-ctx.Done():
		t.Fatal("directory read waited for another runtime's result report")
	}
	if got := slowClaims.Load(); got != 1 {
		t.Fatalf("slow runtime issued %d overlapping claims", got)
	}
	t.Logf("directory read returned in %s while the slow runtime's report was still blocked", time.Since(start))
	releaseReport()
	select {
	case <-nextClaim:
	case <-ctx.Done():
		t.Fatal("wake for the slow runtime was lost during its report")
	}
}

func TestLocalReviewWakeStartsDirectoryReadWhileSameRuntimeGitIsRunning(t *testing.T) {
	d, directory := workspacePagingFixture(t, 1)
	directory.ID, directory.ClaimToken = "directory", "directory"
	git := directory
	git.ID, git.ClaimToken, git.Action, git.Scope = "git", "git", "branches", "checkout"
	repo := createWorktreeTestRepo(t)
	git.Path, git.DirectoryRoot = repo, repo
	d.cfg.WorkspacesRoot = t.TempDir()
	d.localReviewWake = make(chan struct{}, 1)
	base := "/api/daemon/runtimes/" + directory.RuntimeID + "/local-reviews/relay"
	var claims atomic.Int32
	gitClaimed := make(chan struct{})
	barrierChecked := make(chan struct{})
	pages := make(chan protocol.LocalReviewResult, 1)
	branches := make(chan protocol.LocalReviewResult, 1)
	writes := make(chan protocol.LocalReviewResult, 1)
	write := protocol.LocalReviewCommand{ID: "write", ClaimToken: "write", RuntimeID: directory.RuntimeID, Action: "stage"}
	fixture := newGCTestDaemon(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case base + "/claim", base + "/claim-file-reads":
			var claim protocol.LocalReviewClaim
			switch claims.Add(1) {
			case 1:
				claim.Command = &git
				defer close(gitClaimed)
			case 2:
				if r.URL.Path != base+"/claim-file-reads" {
					t.Error("directory was not claimed through the bounded file-read route")
				}
				claim.Command = &directory
				claim.HasMore = true
			case 3:
				if r.URL.Path != base+"/claim-file-reads" {
					t.Error("write barrier was claimed before Git finished")
				}
				defer close(barrierChecked)
			case 4:
				if r.URL.Path != base+"/claim" {
					t.Error("write barrier did not resume on the normal route")
				}
				claim.Command = &write
			}
			if err := json.NewEncoder(w).Encode(claim); err != nil {
				t.Error(err)
			}
		case base + "/git/result", base + "/directory/result", base + "/write/result":
			var result protocol.LocalReviewResult
			if err := json.NewDecoder(r.Body).Decode(&result); err != nil {
				t.Error(err)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			w.WriteHeader(http.StatusNoContent)
			switch r.URL.Path {
			case base + "/git/result":
				branches <- result
			case base + "/directory/result":
				pages <- result
			case base + "/write/result":
				writes <- result
			}
		default:
			t.Errorf("unexpected relay request %s", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	d.client, d.logger = fixture.client, fixture.logger
	if !localReviewOperations.TryLock() {
		t.Fatal("review gate unexpectedly occupied")
	}
	release := sync.OnceFunc(localReviewOperations.Unlock)
	ctx, cancel := context.WithTimeout(t.Context(), 4*time.Second)
	done := make(chan struct{})
	go func() {
		defer close(done)
		d.localReviewLoop(ctx)
	}()
	defer func() {
		release()
		cancel()
		<-done
	}()
	d.handlePendingWorkHint(directory.RuntimeID, protocol.PendingWorkKindLocalReview)
	select {
	case <-gitClaimed:
	case <-ctx.Done():
		t.Fatal("runtime did not claim the Git request")
	}
	d.handlePendingWorkHint(directory.RuntimeID, protocol.PendingWorkKindLocalReview)
	select {
	case result := <-pages:
		var page workspaceDirectoryPage
		if err := json.Unmarshal(result.Page, &page); err != nil || result.Error != "" ||
			len(page.Entries) != 1 || page.Entries[0].Path != "00000.txt" {
			t.Fatalf("unexpected directory result: %+v, decode %v", result, err)
		}
	case <-ctx.Done():
		t.Fatal("same-runtime directory read waited for Git")
	}
	select {
	case <-barrierChecked:
	case <-ctx.Done():
		t.Fatal("runtime did not check the next command through the bounded route")
	}
	release()
	select {
	case result := <-branches:
		if result.Error != "" || len(result.Branches) == 0 {
			t.Fatalf("unexpected Git result: %+v", result)
		}
	case <-ctx.Done():
		t.Fatal("runtime did not report the Git result after releasing its gate")
	}
	select {
	case result := <-writes:
		if result.ClaimToken != write.ClaimToken || result.Error != protocol.LocalReviewWritesRetired {
			t.Fatalf("unexpected write barrier result: %+v", result)
		}
	case <-ctx.Done():
		t.Fatal("queued command did not resume after Git completed")
	}
}
