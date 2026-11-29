//go:build linux || darwin

package workspacefiles

import (
	"context"
	"crypto/sha256"
	"errors"
	"io/fs"
	"os"
	"strings"
	"testing"
)

func TestHandoffReceivePublishesVerifiedFileOnce(t *testing.T) {
	scope, _ := fixture(t)
	target := HandoffPath{Root: scope.Working, Path: "arrived.bin"}
	content := []byte{0, 1, 2, 255}
	manifest := HandoffFileManifest{Bytes: int64(len(content)), SHA256: sha256.Sum256(content)}
	stage, err := OpenHandoffFile(t.Context(), target, manifest)
	if err != nil {
		t.Fatal(err)
	}
	for _, chunk := range [][]byte{content[:1], content[1:]} {
		if n, err := stage.Write(chunk); err != nil || n != len(chunk) {
			t.Fatalf("stage chunk: wrote %d bytes, err %v", n, err)
		}
	}
	assertHandoffAbsent(t, target)
	var proof *HandoffPublicationProof
	result, err := stage.PublishWithProof(t.Context(), func(recorded HandoffPublicationProof) error {
		proof = &recorded
		return nil
	})
	if err != nil || result.Directory || result.Bytes != manifest.Bytes || result.SHA256 != manifest.SHA256 {
		t.Fatalf("publish: %+v, err %v", result, err)
	}
	assertHandoffContent(t, target, string(content))
	if proof != nil && proof.Stage != "" {
		if !ConfirmHandoffPublication(target, *proof) {
			t.Fatal("original staged identity did not survive publication")
		}
		t.Log("verified published entry identity")
	}
	if err := scope.Working.WriteFile(target.Path, []byte("new edits"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := stage.Publish(t.Context()); !errors.Is(err, ErrHandoffClosed) {
		t.Fatalf("second publish: %v", err)
	}
	if err := errors.Join(stage.Close(), stage.Close()); err != nil {
		t.Fatal(err)
	}
	assertHandoffContent(t, target, "new edits")
	assertHandoffStagesClean(t, scope.Working, ".")
}

func TestHandoffReceiveRejectsInvalidOrCanceledContentAndCleansStage(t *testing.T) {
	for _, test := range []struct {
		name, content string
		cancel        bool
		want          error
	}{
		{name: "same size corrupted hash", content: "b", want: ErrHandoffIntegrity},
		{name: "too short", content: "", want: ErrHandoffIntegrity},
		{name: "too long", content: "ab", want: ErrHandoffIntegrity},
		{name: "canceled before publication", content: "a", cancel: true, want: context.Canceled},
	} {
		t.Run(test.name, func(t *testing.T) {
			scope, _ := fixture(t)
			target := HandoffPath{Root: scope.Working, Path: "arrived"}
			manifest := HandoffFileManifest{Bytes: 1, SHA256: sha256.Sum256([]byte("a"))}
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			stage, err := OpenHandoffFile(ctx, target, manifest)
			if err != nil {
				t.Fatal(err)
			}
			n, err := stage.Write([]byte(test.content))
			if len(test.content) > 1 {
				if n != 0 || !errors.Is(err, ErrHandoffIntegrity) {
					t.Fatalf("excess write: wrote %d bytes, err %v", n, err)
				}
			} else if err != nil || n != len(test.content) {
				t.Fatalf("stage chunk: wrote %d bytes, err %v", n, err)
			}
			if test.cancel {
				cancel()
			}
			if _, err := stage.Publish(ctx); !errors.Is(err, test.want) {
				t.Fatalf("publish: got %v, want %v", err, test.want)
			}
			assertHandoffAbsent(t, target)
			assertHandoffStagesClean(t, scope.Working, ".")
		})
	}
}

func TestHandoffReceiveAbandonsPartialFileWithoutPublishing(t *testing.T) {
	scope, _ := fixture(t)
	target := HandoffPath{Root: scope.Working, Path: "arrived"}
	stage, err := OpenHandoffFile(t.Context(), target, HandoffFileManifest{Bytes: 2, SHA256: sha256.Sum256([]byte("ab"))})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := stage.Write([]byte("a")); err != nil {
		t.Fatal(err)
	}
	if err := errors.Join(stage.Close(), stage.Close()); err != nil {
		t.Fatal(err)
	}
	if _, err := stage.Publish(t.Context()); !errors.Is(err, ErrHandoffClosed) {
		t.Fatalf("publish after abort: %v", err)
	}
	assertHandoffAbsent(t, target)
	assertHandoffStagesClean(t, scope.Working, ".")
}

func TestHandoffReceiveNeverOverwritesLateTarget(t *testing.T) {
	scope, _ := fixture(t)
	target := HandoffPath{Root: scope.Working, Path: "arrived"}
	stage, err := OpenHandoffFile(t.Context(), target, HandoffFileManifest{Bytes: 1, SHA256: sha256.Sum256([]byte("a"))})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := stage.Write([]byte("a")); err != nil {
		t.Fatal(err)
	}
	if err := scope.Working.WriteFile(target.Path, []byte("late target"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := stage.Publish(t.Context()); !errors.Is(err, os.ErrExist) {
		t.Fatalf("publish: %v", err)
	}
	assertHandoffContent(t, target, "late target")
	assertHandoffStagesClean(t, scope.Working, ".")
}

func TestHandoffReceiveRejectsReplacedDestinationParent(t *testing.T) {
	scope, _ := fixture(t)
	if err := scope.Working.Mkdir("parent", 0o700); err != nil {
		t.Fatal(err)
	}
	target := HandoffPath{Root: scope.Working, Path: "parent/arrived"}
	stage, err := OpenHandoffFile(t.Context(), target, HandoffFileManifest{SHA256: sha256.Sum256(nil)})
	if err != nil {
		t.Fatal(err)
	}
	if err := scope.Working.Rename("parent", "original-parent"); err != nil {
		t.Fatal(err)
	}
	if err := scope.Working.Mkdir("parent", 0o700); err != nil {
		t.Fatal(err)
	}
	if _, err := stage.Publish(t.Context()); !errors.Is(err, ErrUnsupportedEntry) {
		t.Fatalf("publish: %v", err)
	}
	assertHandoffAbsent(t, target)
	assertHandoffAbsent(t, HandoffPath{Root: scope.Working, Path: "original-parent/arrived"})
	assertHandoffStagesClean(t, scope.Working, "original-parent")
}

func assertHandoffAbsent(t *testing.T, target HandoffPath) {
	t.Helper()
	if _, err := target.Root.Lstat(target.Path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected %q to be absent: %v", target.Path, err)
	}
}

func assertHandoffContent(t *testing.T, target HandoffPath, want string) {
	t.Helper()
	body, err := target.Root.ReadFile(target.Path)
	if err != nil || string(body) != want {
		t.Fatalf("read %q: got %q, err %v, want %q", target.Path, string(body), err, want)
	}
}

func assertHandoffStagesClean(t *testing.T, root *os.Root, parent string) {
	t.Helper()
	base := strings.TrimPrefix(parent+"/.multica/workspace-handoff", "./")
	entries, err := fs.ReadDir(root.FS(), base)
	if errors.Is(err, os.ErrNotExist) {
		return
	}
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), "handoff-") {
			t.Fatalf("staging entry remained at %s/%s", base, entry.Name())
		}
	}
}
