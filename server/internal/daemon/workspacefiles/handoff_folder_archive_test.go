//go:build linux || darwin

package workspacefiles

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestHandoffFolderArchiveIsDeterministicAndPublishesWholeTree(t *testing.T) {
	first, _ := fixture(t)
	second, _ := fixture(t)
	destination, _ := fixture(t)
	private, _ := fixture(t)

	// The root names, file timestamps, and insertion order differ.
	writeHandoffArchiveTree(t, first.Working, "first", false)
	writeHandoffArchiveTree(t, second.Working, "second", true)
	input := HandoffPath{Root: first.Working, Path: "first"}
	archive, err := ExportHandoffFolder(t.Context(), input, private.Storage)
	if err != nil {
		t.Fatal(err)
	}
	defer archive.Close()
	other, err := ExportHandoffFolder(t.Context(), HandoffPath{Root: second.Working, Path: "second"}, private.Storage)
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()

	data, err := io.ReadAll(archive)
	if err != nil {
		t.Fatal(err)
	}
	if want := (HandoffFileManifest{Bytes: int64(len(data)), SHA256: sha256.Sum256(data)}); archive.Manifest() != want || other.Manifest() != want {
		t.Fatalf("archive differs from actual stream: exported %+v, equivalent %+v, expected %+v", archive.Manifest(), other.Manifest(), want)
	}
	target := HandoffPath{Root: destination.Working, Path: "incoming"}
	stage, err := StageHandoffFolder(t.Context(), target, HandoffFolderInput{Reader: other, Manifest: other.Manifest()})
	if err != nil {
		t.Fatal(err)
	}
	assertHandoffAbsent(t, target)
	result, err := stage.Publish(t.Context())
	if err != nil || !result.Directory || result.Bytes != 12 {
		t.Fatalf("folder publication: %+v, err %v", result, err)
	}
	for name, value := range map[string]string{"notes/文件.txt": "record", "script.sh": "script"} {
		assertHandoffContent(t, HandoffPath{Root: destination.Working, Path: "incoming/" + name}, value)
		assertHandoffContent(t, HandoffPath{Root: first.Working, Path: "first/" + name}, value)
		assertHandoffContent(t, HandoffPath{Root: second.Working, Path: "second/" + name}, value)
	}
	if entries, err := fs.ReadDir(destination.Working.FS(), "incoming/notes/empty"); err != nil || len(entries) != 0 {
		t.Fatalf("empty subdirectory: %+v, err %v", entries, err)
	}
	info, err := destination.Working.Stat("incoming/script.sh")
	if err != nil || info.Mode().Perm()&0o100 == 0 {
		t.Fatalf("executable bit lost: %v, %v", info, err)
	}
	if err := errors.Join(archive.Close(), other.Close(), archive.Close()); err != nil {
		t.Fatal(err)
	}
	assertHandoffStagesClean(t, destination.Working, ".")
	assertArchivePrivateRootEmpty(t, private.Storage)
}

func TestHandoffFolderArchiveLateCollisionKeepsExistingDirectory(t *testing.T) {
	source, _ := fixture(t)
	dest, _ := fixture(t)
	writeHandoffArchiveTree(t, source.Working, "tree", false)
	archive, err := ExportHandoffFolder(t.Context(), HandoffPath{Root: source.Working, Path: "tree"}, source.Storage)
	if err != nil {
		t.Fatal(err)
	}
	defer archive.Close()
	target := HandoffPath{Root: dest.Working, Path: "arrived"}
	stage, err := StageHandoffFolder(t.Context(), target, HandoffFolderInput{Reader: archive, Manifest: archive.Manifest()})
	if err != nil {
		t.Fatal(err)
	}
	if err := dest.Working.Mkdir(target.Path, 0o700); err != nil {
		t.Fatal(err)
	}
	before, err := dest.Working.Stat(target.Path)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := stage.Publish(t.Context()); !errors.Is(err, os.ErrExist) {
		t.Fatalf("late collision was not rejected: %v", err)
	}
	after, err := dest.Working.Stat(target.Path)
	if err != nil || !os.SameFile(before, after) {
		t.Fatalf("late target was replaced: %v, %v", after, err)
	}
	assertHandoffAbsent(t, HandoffPath{Root: dest.Working, Path: target.Path + "/script.sh"})
	assertHandoffContent(t, HandoffPath{Root: source.Working, Path: "tree/script.sh"}, "script")
	assertHandoffStagesClean(t, dest.Working, ".")
}

func TestHandoffFolderArchiveExportRejectsUnsafeOrOversizedTrees(t *testing.T) {
	for _, test := range []struct {
		name    string
		prepare func(*os.Root) error
		want    error
	}{
		{name: "symbolic link", prepare: func(root *os.Root) error { return root.Symlink("../unknown", "tree/link") }, want: ErrUnsupportedEntry},
		{name: "reserved directory", prepare: func(root *os.Root) error { return root.Mkdir("tree/.multica", 0o700) }, want: ErrUnsupportedEntry},
		{name: "oversized logical file", prepare: func(root *os.Root) error {
			file, err := root.Create("tree/oversized")
			if err != nil {
				return err
			}
			return errors.Join(file.Truncate(MaxHandoffFolderArchiveBytes+1), file.Close())
		}, want: ErrHandoffFolderSize},
	} {
		t.Run(test.name, func(t *testing.T) {
			source, _ := fixture(t)
			writeHandoffArchiveTree(t, source.Working, "tree", false)
			if err := test.prepare(source.Working); err != nil {
				t.Fatal(err)
			}
			if archive, err := ExportHandoffFolder(t.Context(), HandoffPath{Root: source.Working, Path: "tree"}, source.Storage); archive != nil || !errors.Is(err, test.want) {
				t.Fatalf("export: artifact %v, err %v, want %v", archive, err, test.want)
			}
			assertHandoffContent(t, HandoffPath{Root: source.Working, Path: "tree/script.sh"}, "script")
			assertArchivePrivateRootEmpty(t, source.Storage)
		})
	}
}

func TestHandoffFolderArchiveRejectsStorageInsideSource(t *testing.T) {
	source, _ := fixture(t)
	writeHandoffArchiveTree(t, source.Working, "tree", false)
	inside, err := source.Working.OpenRoot("tree/notes/empty")
	if err != nil {
		t.Fatal(err)
	}
	defer inside.Close()
	if _, err := ExportHandoffFolder(t.Context(), HandoffPath{Root: source.Working, Path: "tree"}, inside); !errors.Is(err, ErrHandoffFolderArchive) {
		t.Fatalf("source-local temp root admitted: %v", err)
	}
	assertArchivePrivateRootEmpty(t, inside)
}

func TestHandoffFolderArchiveCancellationCleansImport(t *testing.T) {
	root, _ := fixture(t)
	writeHandoffArchiveTree(t, root.Working, "tree", false)
	archive, err := ExportHandoffFolder(t.Context(), HandoffPath{Root: root.Working, Path: "tree"}, root.Storage)
	if err != nil {
		t.Fatal(err)
	}
	defer archive.Close()
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	receiver := &cancelArchiveReader{reader: archive, left: 1025, cancel: cancel}
	target := HandoffPath{Root: root.Working, Path: "received"}
	_, err = StageHandoffFolder(ctx, target, HandoffFolderInput{Reader: receiver, Manifest: archive.Manifest()})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("cancel while staging: %v", err)
	}
	assertHandoffAbsent(t, target)
	assertHandoffStagesClean(t, root.Working, ".")
	assertHandoffContent(t, HandoffPath{Root: root.Working, Path: "tree/script.sh"}, "script")
}

type cancelArchiveReader struct {
	reader io.Reader
	left   int
	cancel context.CancelFunc
}

func (r *cancelArchiveReader) Read(p []byte) (int, error) {
	n, err := r.reader.Read(p)
	r.left -= n
	if r.left <= 0 {
		r.cancel()
	}
	return n, err
}

func writeHandoffArchiveTree(t *testing.T, root *os.Root, name string, reverse bool) {
	t.Helper()
	if err := root.MkdirAll(filepath.Join(name, "notes", "empty"), 0o700); err != nil {
		t.Fatal(err)
	}
	paths := []string{"script.sh", "notes/文件.txt"}
	if reverse {
		paths[0], paths[1] = paths[1], paths[0]
	}
	for _, relative := range paths {
		data, mode := []byte("record"), os.FileMode(0o600)
		if relative == "script.sh" {
			data, mode = []byte("script"), 0o700
		}
		file := filepath.Join(name, relative)
		if err := root.WriteFile(file, data, mode); err != nil {
			t.Fatal(err)
		}
		if reverse {
			timestamp := time.Unix(12345, 0)
			if err := root.Chtimes(file, timestamp, timestamp); err != nil {
				t.Fatal(err)
			}
		}
	}
}

func assertArchivePrivateRootEmpty(t *testing.T, root *os.Root) {
	t.Helper()
	if entries, err := fs.ReadDir(root.FS(), "."); err != nil || len(entries) != 0 {
		t.Fatalf("private artifact remains: %v, %v", entries, err)
	}
}

func archiveInput(data []byte) HandoffFolderInput {
	return HandoffFolderInput{Reader: bytes.NewReader(data), Manifest: HandoffFileManifest{
		Bytes: int64(len(data)), SHA256: sha256.Sum256(data),
	}}
}
