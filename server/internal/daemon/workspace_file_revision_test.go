package daemon

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/pkg/protocol"
)

func TestWorkspaceFileContentContinuationRejectsSameSizeReplacement(t *testing.T) {
	d := worktreeTestDaemon(t)
	d.runtimeIndex = map[string]Runtime{"runtime": {ID: "runtime"}}
	root := t.TempDir()
	const name = "report.txt"
	path := filepath.Join(root, name)
	modified := time.Unix(1_700_000_000, 0)
	write := func(path, body string) {
		t.Helper()
		if err := os.WriteFile(path, []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(path, modified, modified); err != nil {
			t.Fatal(err)
		}
	}
	write(path, "hello\r\nworld")
	request := protocol.LocalReviewCommand{RuntimeID: "runtime", WorkspaceID: "ws", ProjectResourceID: "resource", Path: root, Action: "file_content", RelativePath: name, Limit: 7}
	readPage := func(request protocol.LocalReviewCommand) (revision, text string) {
		t.Helper()
		result := d.runRemoteReview(t.Context(), request)
		if result.Error != "" {
			t.Fatalf("read page: %s", result.Error)
		}
		var page struct {
			Revision string `json:"content_revision"`
			Content  struct {
				Text string `json:"text"`
			} `json:"content"`
		}
		if err := json.Unmarshal(result.Page, &page); err != nil {
			t.Fatal(err)
		}
		return page.Revision, page.Content.Text
	}

	revision, first := readPage(request)
	if len(revision) != 64 || first != "hello\r\n" {
		t.Fatalf("invalid first page: revision %q, text %q", revision, first)
	}
	request.Offset, request.SnapshotID = 7, revision
	if continuationRevision, second := readPage(request); continuationRevision != revision || second != "world" {
		t.Fatalf("invalid continuation: revision %q, text %q", continuationRevision, second)
	}

	replacement := filepath.Join(root, "replacement.txt")
	write(replacement, "hello\r\nother")
	if err := os.Rename(replacement, path); err != nil {
		t.Fatal(err)
	}
	result := d.runRemoteReview(t.Context(), request)
	if result.Error == "" || len(result.Page) != 0 {
		t.Fatalf("accepted new bytes under an old revision: %s", result.Page)
	}
	request.SnapshotID = "" // Older callers can still request an unpinned page.
	if newRevision, second := readPage(request); newRevision == revision || second != "other" {
		t.Fatalf("invalid unpinned read: revision %q, text %q", newRevision, second)
	}
}
