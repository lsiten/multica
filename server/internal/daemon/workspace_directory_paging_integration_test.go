package daemon

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/workspacereviewpeer"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

func wideWorkspaceReviewDirectory(t testing.TB, count int) (*workspaceReviewSession, workspaceReviewPeerTarget, string) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("fixture requires literal angle brackets and trailing dots in filenames")
	}
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	relative := strings.Repeat("nested/", 4) + strings.Repeat("<", 95)
	physical := filepath.Join(root, filepath.FromSlash(relative))
	if err := os.MkdirAll(physical, 0o700); err != nil {
		t.Fatal(err)
	}
	for i := range count {
		name := fmt.Sprintf("%05d-%s.txt", i, strings.Repeat("&", 48))
		workspacePagingWrite(t, physical, name, "")
		if i%10 == 0 {
			workspacePagingWrite(t, physical, fmt.Sprintf("%05d-invisible.", i), "")
		}
	}
	session, err := newWorkspaceReviewSession(t.Context(), workspaceReviewPeerScope{
		workspace: "workspace", runtime: "runtime", actor: "actor", resource: "project", root: root, path: root, kind: "checkout",
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(session.cancel)
	info, err := os.Lstat(root)
	if err != nil {
		t.Fatal(err)
	}
	return session, workspaceReviewPeerTarget{path: root, bound: root, info: info, boundInfo: info}, relative
}

func TestWorkspaceReviewPeerWideDirectoryPreservesRawOffsets(t *testing.T) {
	const fileCount = 130
	session, target, relative := wideWorkspaceReviewDirectory(t, fileCount)
	var d Daemon
	request := workspacereviewpeer.Request{Operation: workspacereviewpeer.ListDirectories, Path: relative, Limit: 100}
	offset, seen := 0, 0
	var revision string
	for {
		raw, err := d.readWorkspaceReviewPeer(t.Context(), session, target, request)
		if err != nil || len(raw) > workspaceReviewResultBudget {
			t.Fatalf("directory response at offset %d: %d bytes, %v", offset, len(raw), err)
		}
		var page workspaceReviewDirectoryPage
		if err := json.Unmarshal(raw, &page); err != nil {
			t.Fatal(err)
		}
		if offset == 0 {
			revision = page.ListingRevision
			if len(page.Entries) == 0 || len(page.Entries) >= int(request.Limit) ||
				!page.HasMore || page.NextOffset <= len(page.Entries) {
				t.Fatalf("the first fitted page did not advance past filtered names: %d entries, offset %d", len(page.Entries), page.NextOffset)
			}
		}
		if page.ListingRevision != revision || page.NextOffset < offset+len(page.Entries) {
			t.Fatalf("listing shifted at offset %d: revision %q next offset %d", offset, page.ListingRevision, page.NextOffset)
		}
		for _, entry := range page.Entries {
			want := fmt.Sprintf("%s/%05d-%s.txt", relative, seen, strings.Repeat("&", 48))
			if entry.Path != want {
				t.Fatalf("entry %d = %q, want %q", seen, entry.Path, want)
			}
			seen++
		}
		if !page.HasMore {
			if page.NextCursor != "" || seen != fileCount || page.NextOffset != fileCount+13 {
				t.Fatalf("final page has %d visible entries, raw offset %d, cursor %q", seen, page.NextOffset, page.NextCursor)
			}
			return
		}
		if page.NextCursor == "" || page.NextOffset <= offset {
			t.Fatalf("continuation did not advance at offset %d", offset)
		}
		request.Cursor, offset = page.NextCursor, page.NextOffset
	}
}

func BenchmarkWorkspaceReviewPeerWideDirectory(b *testing.B) {
	session, target, relative := wideWorkspaceReviewDirectory(b, 2048)
	var d Daemon
	request := workspacereviewpeer.Request{Operation: workspacereviewpeer.ListDirectories, Path: relative, Limit: 100}
	b.ReportAllocs()
	durations := make([]time.Duration, 0, 100)
	for b.Loop() {
		started := time.Now()
		raw, err := d.readWorkspaceReviewPeerDirectory(b.Context(), session, target, request, workspaceDirectoryBounds{limit: 100})
		if err != nil {
			b.Fatal(err)
		}
		durations = append(durations, time.Since(started))
		if len(raw) > workspaceReviewResultBudget {
			b.Fatalf("directory page exceeded the frame budget: %d bytes", len(raw))
		}
	}
	slices.Sort(durations)
	b.ReportMetric(float64(durations[(len(durations)-1)*95/100].Microseconds()), "p95-us/request")
}

func workspacePagingFixture(t testing.TB, count int) (*Daemon, protocol.LocalReviewCommand) {
	t.Helper()
	d := &Daemon{runtimeIndex: map[string]Runtime{"runtime": {ID: "runtime"}}}
	root := t.TempDir()
	for i := count - 1; i >= 0; i-- {
		workspacePagingWrite(t, root, fmt.Sprintf("%05d.txt", i), "abc")
	}
	recursive := false
	return d, protocol.LocalReviewCommand{
		RuntimeID: "runtime", WorkspaceID: "workspace", ProjectResourceID: "resource", ActorID: "actor",
		Path: root, Action: "workspace_files", Recursive: &recursive, Limit: 100,
	}
}

func workspacePagingWrite(t testing.TB, root, name, content string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(root, name), []byte(content), 0600); err != nil {
		t.Fatal(err)
	}
}

func workspacePagingModifiedAt(t testing.TB, root, name string) int64 {
	t.Helper()
	info, err := os.Stat(filepath.Join(root, filepath.FromSlash(name)))
	if err != nil {
		t.Fatal(err)
	}
	return info.ModTime().UnixMilli()
}

func workspacePagingRequest(t testing.TB, d *Daemon, request protocol.LocalReviewCommand) (workspaceDirectoryPage, int) {
	t.Helper()
	result := d.runRemoteReview(t.Context(), request)
	if result.Error != "" {
		t.Fatal(result.Error)
	}
	var page workspaceDirectoryPage
	if err := json.Unmarshal(result.Page, &page); err != nil {
		t.Fatal(err)
	}
	return page, len(result.Page)
}

func BenchmarkWorkspaceDirectoryPaging(b *testing.B) {
	const count = 4096
	for _, scenario := range []string{"first-page", "continuation"} {
		b.Run(scenario, func(b *testing.B) {
			d, request := workspacePagingFixture(b, count)
			page, _ := workspacePagingRequest(b, d, request)
			if scenario == "continuation" {
				request.Offset = page.NextOffset
			}
			b.ReportAllocs()
			var payloadBytes int
			var durations []time.Duration
			for b.Loop() {
				start := time.Now()
				page, payloadBytes = workspacePagingRequest(b, d, request)
				durations = append(durations, time.Since(start))
			}
			if len(page.Entries) != request.Limit || page.NextOffset != request.Offset+request.Limit {
				b.Fatalf("unexpected page length=%d next offset=%d", len(page.Entries), page.NextOffset)
			}
			b.ReportMetric(float64(payloadBytes), "payload-B/request")
			slices.Sort(durations)
			b.ReportMetric(float64(durations[(len(durations)-1)*50/100].Microseconds()), "p50-us/request")
			b.ReportMetric(float64(durations[(len(durations)-1)*95/100].Microseconds()), "p95-us/request")
		})
	}
}

func TestWorkspaceDirectoryPagingRefreshesNamesAndMetadata(t *testing.T) {
	d, request := workspacePagingFixture(t, 257)
	first, _ := workspacePagingRequest(t, d, request)
	if len(first.Entries) != 100 || first.Entries[0].Path != "00000.txt" || first.NextOffset != 100 {
		t.Fatalf("unexpected first page length=%d next offset=%d", len(first.Entries), first.NextOffset)
	}

	request.Offset = first.NextOffset
	workspacePagingWrite(t, request.Path, "00100.txt", "changed")
	second, _ := workspacePagingRequest(t, d, request)
	if len(second.Entries) != 100 || second.Entries[0] != (workspaceDirectoryEntry{Path: "00100.txt", Size: 7, ModifiedAtMS: workspacePagingModifiedAt(t, request.Path, "00100.txt")}) ||
		second.Entries[99].Path != "00199.txt" || second.NextOffset != 200 {
		t.Fatalf("continuation lost updated metadata or ordering: %+v", second)
	}

	if err := os.Remove(filepath.Join(request.Path, "00100.txt")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(t.TempDir(), filepath.Join(request.Path, "00100.txt")); err != nil {
		t.Fatal(err)
	}
	workspacePagingWrite(t, request.Path, "00100-added.txt", "")
	// Set a distinct directory time even on filesystems with coarse timestamps.
	revision := time.Unix(1234567890, 0)
	if err := os.Chtimes(request.Path, revision, revision); err != nil {
		t.Fatal(err)
	}
	updated, _ := workspacePagingRequest(t, d, request)
	if len(updated.Entries) != 100 || updated.Entries[0].Path != "00100-added.txt" ||
		updated.Entries[99].Path != "00199.txt" || updated.NextOffset != 201 {
		t.Fatalf("changed continuation returned stale names or exposed a symlink: %+v", updated)
	}
	request.Offset = updated.NextOffset
	last, _ := workspacePagingRequest(t, d, request)
	if len(last.Entries) != 57 || last.Entries[0].Path != "00200.txt" || last.Entries[56].Path != "00256.txt" || last.HasMore {
		t.Fatalf("unexpected final page: %+v", last)
	}
	t.Log("first=100 second=100 changed=100 final=57; mutation shifts raw offset 200 -> 201, excludes symlink, and retains metadata")
}

func TestWorkspaceDirectoryPagingListsLargeDirectoryInOrder(t *testing.T) {
	const count = 4096
	d, request := workspacePagingFixture(t, count)
	pages, payloadBytes := 0, 0
	for request.Offset < count {
		page, bytes := workspacePagingRequest(t, d, request)
		pages++
		payloadBytes += bytes
		want := min(request.Limit, count-request.Offset)
		next := request.Offset + want
		if len(page.Entries) != want || page.NextOffset != next || page.HasMore != (next < count) {
			t.Fatalf("offset %d: entries=%d next=%d has_more=%t", request.Offset, len(page.Entries), page.NextOffset, page.HasMore)
		}
		for i, entry := range page.Entries {
			if name := fmt.Sprintf("%05d.txt", request.Offset+i); entry.Path != name || entry.Size != 3 || entry.Directory {
				t.Fatalf("offset %d: got %+v, want %s", request.Offset+i, entry, name)
			}
		}
		request.Offset = next
	}
	t.Logf("entries=%d consecutive requests=%d daemon response bytes=%d", count, pages, payloadBytes)
}

func TestWorkspaceDirectoryPagingReopensReplacedDirectory(t *testing.T) {
	d, request := workspacePagingFixture(t, 0)
	request.RelativePath = "browse"
	request.Limit = 1
	browse := filepath.Join(request.Path, request.RelativePath)
	replacement := filepath.Join(request.Path, "replacement")
	revision := time.Unix(1234567890, 0)
	for i, path := range []string{browse, replacement} {
		if err := os.Mkdir(path, 0700); err != nil {
			t.Fatal(err)
		}
		for j := range 2 {
			workspacePagingWrite(t, path, fmt.Sprintf("%d%d.txt", i, j), "")
		}
		if err := os.Chtimes(path, revision, revision); err != nil {
			t.Fatal(err)
		}
	}
	first, _ := workspacePagingRequest(t, d, request)
	if len(first.Entries) != 1 || first.Entries[0].Path != "browse/00.txt" || !first.HasMore {
		t.Fatalf("unexpected starting page: %+v", first)
	}
	if err := os.Rename(browse, filepath.Join(request.Path, "retired")); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(replacement, browse); err != nil {
		t.Fatal(err)
	}
	request.Offset = first.NextOffset
	second, _ := workspacePagingRequest(t, d, request)
	if len(second.Entries) != 1 || second.Entries[0].Path != "browse/11.txt" || second.HasMore {
		t.Fatalf("continuation reused a replaced directory with matching mtime: %+v", second)
	}
	if err := os.Rename(browse, filepath.Join(request.Path, "retired-replacement")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(t.TempDir(), browse); err != nil {
		t.Fatal(err)
	}
	if result := d.runRemoteReview(t.Context(), request); result.Error != "workspace file escapes task directory\n" || len(result.Page) != 0 {
		t.Fatalf("warm continuation bypassed path validation: %+v", result)
	}
	t.Log("same-mtime replacement returned browse/11.txt and the subsequent outside symlink returned no page")
}
