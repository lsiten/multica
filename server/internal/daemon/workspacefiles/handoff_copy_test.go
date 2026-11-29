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

func TestHandoffCopiesDirectoryAndKeepsSourceAvailable(t *testing.T) {
	source, _ := fixture(t)
	destination, _ := fixture(t)
	if err := source.Working.MkdirAll("tree/nested/empty", 0o700); err != nil {
		t.Fatal(err)
	}
	for name, body := range map[string]string{"tree/first.txt": "alpha", "tree/nested/second.txt": "bravo"} {
		if err := source.Working.WriteFile(name, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	target := HandoffPath{Root: destination.Working, Path: "received"}
	result, err := CopyHandoff(t.Context(), HandoffPath{Root: source.Working, Path: "tree"}, target)
	if err != nil || !result.Directory || result.Bytes != 10 {
		t.Fatalf("directory copy: %+v, err %v", result, err)
	}
	for name, body := range map[string]string{"first.txt": "alpha", "nested/second.txt": "bravo"} {
		assertHandoffContent(t, HandoffPath{Root: source.Working, Path: "tree/" + name}, body)
		assertHandoffContent(t, HandoffPath{Root: destination.Working, Path: "received/" + name}, body)
	}
	list, err := fs.ReadDir(destination.Working.FS(), "received/nested/empty")
	if err != nil || len(list) != 0 {
		t.Fatalf("empty directory: %v, err %v", list, err)
	}
	info, err := destination.Working.Stat("received")
	if err != nil || info.Mode().Perm()&0o077 != 0 {
		t.Fatalf("private directory permissions were widened: %v, err %v", info, err)
	}
	assertHandoffStagesClean(t, destination.Working, ".")
}

func TestHandoffFileCopyPreservesBytesAndExecutablePermission(t *testing.T) {
	source, _ := fixture(t)
	destination, _ := fixture(t)
	sourcePath := HandoffPath{Root: source.Working, Path: "script"}
	target := HandoffPath{Root: destination.Working, Path: "script-copy"}
	body := []byte("#!/bin/sh\n")
	if err := source.Working.WriteFile(sourcePath.Path, body, 0o700); err != nil {
		t.Fatal(err)
	}
	result, err := CopyHandoff(t.Context(), sourcePath, target)
	if err != nil || result.Directory || result.Bytes != int64(len(body)) || result.SHA256 != sha256.Sum256(body) {
		t.Fatalf("file copy: %+v, err %v", result, err)
	}
	info, err := destination.Working.Stat(target.Path)
	if err != nil || info.Mode().Perm()&0o100 != 0o100 {
		t.Fatalf("destination is not executable: %v, err %v", info, err)
	}
	assertHandoffContent(t, sourcePath, string(body))
	assertHandoffContent(t, target, string(body))
}

func TestHandoffRejectsSymlinkAndBoundedTreeWithoutPartialPublication(t *testing.T) {
	for _, test := range []struct {
		name    string
		prepare func(*os.Root) error
		want    error
	}{
		{name: "tree contains symlink", prepare: func(root *os.Root) error { return root.Symlink("../outside", "tree/link") }, want: ErrUnsupportedEntry},
		{name: "tree contains reserved entry", prepare: func(root *os.Root) error { return root.Mkdir("tree/.multica", 0o700) }, want: ErrUnsupportedEntry},
		{name: "tree exceeds recursion bound", prepare: func(root *os.Root) error {
			return root.MkdirAll("tree/"+strings.Repeat("deep/", maxHandoffDepth+1), 0o700)
		}, want: ErrHandoffTreeLimit},
	} {
		t.Run(test.name, func(t *testing.T) {
			source, _ := fixture(t)
			destination, _ := fixture(t)
			if err := errors.Join(
				source.Working.Mkdir("tree", 0o700),
				source.Working.WriteFile("tree/first", []byte("untouched"), 0o600),
				source.Working.WriteFile("outside", []byte("protected"), 0o600),
				test.prepare(source.Working),
			); err != nil {
				t.Fatal(err)
			}
			target := HandoffPath{Root: destination.Working, Path: "received"}
			if _, err := CopyHandoff(t.Context(), HandoffPath{Root: source.Working, Path: "tree"}, target); !errors.Is(err, test.want) {
				t.Fatalf("directory copy: %v, want %v", err, test.want)
			}
			assertHandoffAbsent(t, target)
			assertHandoffContent(t, HandoffPath{Root: source.Working, Path: "tree/first"}, "untouched")
			assertHandoffContent(t, HandoffPath{Root: source.Working, Path: "outside"}, "protected")
			assertHandoffStagesClean(t, destination.Working, ".")
		})
	}
}

func TestHandoffRejectsSameSizeSourceReplacementAfterStagingStarts(t *testing.T) {
	source, _ := fixture(t)
	destination, _ := fixture(t)
	sourcePath := HandoffPath{Root: source.Working, Path: "source"}
	target := HandoffPath{Root: destination.Working, Path: "received"}
	if err := source.Working.WriteFile(sourcePath.Path, []byte("first"), 0o600); err != nil {
		t.Fatal(err)
	}
	original, err := source.Working.Stat(sourcePath.Path)
	if err != nil {
		t.Fatal(err)
	}
	ctx := &handoffCopyTestContext{Context: t.Context(), afterStaging: func() bool {
		paths, err := fs.Glob(destination.Working.FS(), ".multica/workspace-handoff/handoff-*/payload")
		if err != nil {
			t.Fatal(err)
		}
		if len(paths) == 0 {
			return false
		}
		if err := source.Working.WriteFile("replacement", []byte("later"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := source.Working.Chtimes("replacement", original.ModTime(), original.ModTime()); err != nil {
			t.Fatal(err)
		}
		if err := source.Working.Rename("replacement", sourcePath.Path); err != nil {
			t.Fatal(err)
		}
		return true
	}}
	if _, err := CopyHandoff(ctx, sourcePath, target); !errors.Is(err, ErrHandoffSourceChanged) || !ctx.ran {
		t.Fatalf("copy with source replacement: callback ran %v, err %v", ctx.ran, err)
	}
	assertHandoffAbsent(t, target)
	assertHandoffContent(t, sourcePath, "later")
	assertHandoffStagesClean(t, destination.Working, ".")
}

type handoffCopyTestContext struct {
	context.Context
	afterStaging func() bool
	ran          bool
}

func (c *handoffCopyTestContext) Err() error {
	if !c.ran {
		c.ran = c.afterStaging()
	}
	return c.Context.Err()
}
