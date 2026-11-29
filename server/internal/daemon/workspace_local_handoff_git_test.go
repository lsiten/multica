//go:build linux || darwin

package daemon

import (
	"crypto/sha256"
	"os"
	"testing"

	"github.com/multica-ai/multica/server/internal/daemon/localreview"
	"github.com/multica-ai/multica/server/internal/daemon/workspacefiles"
)

func TestGitReviewHidesActiveHandoffStages(t *testing.T) {
	repo := createWorktreeTestRepo(t)
	root, err := os.OpenRoot(repo)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { root.Close() })
	if err := root.Mkdir("nested", 0o700); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{"root-result", "nested/nested-result"} {
		content := []byte("private staged bytes")
		stage, err := workspacefiles.OpenHandoffFile(t.Context(), workspacefiles.HandoffPath{Root: root, Path: path}, workspacefiles.HandoffFileManifest{
			Bytes: int64(len(content)), SHA256: sha256.Sum256(content),
		})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { stage.Close() })
		if _, err := stage.Write(content); err != nil {
			t.Fatal(err)
		}
	}
	if raw := worktreeTestGit(t, repo, "status", "--porcelain=v1", "--untracked-files=all"); raw == "" {
		t.Fatal("fixture did not expose the live staging payloads to unfiltered Git")
	}
	store, err := localreview.OpenBlobStore(t.TempDir(), 4<<20)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()

	t.Run("clean view excludes both stages", func(t *testing.T) {
		index, err := localreview.ReadIndexStatus(t.Context(), repo)
		if err != nil || len(index.Files) != 0 {
			t.Fatalf("index disclosed live stage: %+v, %v", index.Files, err)
		}
		version, err := store.CaptureWorking(t.Context(), localreview.WorkingVersionRequest{Path: repo, Target: "main"})
		if err != nil || version.Header.Dirty || len(version.Files) != 0 {
			t.Fatalf("working snapshot disclosed stage: dirty=%v files=%d, %v", version.Header.Dirty, len(version.Files), err)
		}
		legacy, err := localreview.Read(t.Context(), repo, "main")
		if err != nil || legacy.Dirty || len(legacy.Files) != 0 {
			t.Fatalf("legacy review disclosed stage: dirty=%v files=%d, %v", legacy.Dirty, len(legacy.Files), err)
		}
	})

	t.Run("unrelated untracked metadata remains reviewable", func(t *testing.T) {
		const note = "nested/.multica/user-note.txt"
		if err := root.WriteFile(note, []byte("public fixture note"), 0o600); err != nil {
			t.Fatal(err)
		}
		index, err := localreview.ReadIndexStatus(t.Context(), repo)
		if err != nil || len(index.Files) != 1 || index.Files[0].Path != note || !index.Files[0].Untracked {
			t.Fatalf("expected index to show only unrelated note: %+v, %v", index.Files, err)
		}
		version, err := store.CaptureWorking(t.Context(), localreview.WorkingVersionRequest{Path: repo, Target: "main"})
		if err != nil || !version.Header.Dirty || len(version.Files) != 1 || version.Files[0].Path != note {
			t.Fatalf("expected working snapshot to show only unrelated note: %+v, %v", version, err)
		}
		legacy, err := localreview.Read(t.Context(), repo, "main")
		if err != nil || len(legacy.Files) != 1 || legacy.Files[0].Path != note {
			t.Fatalf("expected legacy review to show only unrelated note: %+v, %v", legacy.Files, err)
		}
	})
}
