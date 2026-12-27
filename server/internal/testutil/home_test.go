package testutil

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestScratchHomesStayPrivateAndUseOneCleanupRoot(t *testing.T) {
	t.Setenv(ScratchRootEnv, "")
	t.Setenv("HOME", t.TempDir())
	t.Setenv("USERPROFILE", t.TempDir())

	parent, err := IsolateUserHome("suite-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = RemoveScratchHome(parent) })
	// Simulate two re-executions. Neither gets the other process's profile,
	// and even a grandchild remains owned by the outermost suite.
	var previous string
	for range 2 {
		child, err := IsolateUserHome("helper-")
		if err != nil {
			t.Fatal(err)
		}
		if filepath.Dir(child) != parent || child == previous || os.Getenv("HOME") != child || os.Getenv("USERPROFILE") != child {
			t.Fatalf("unexpected helper home %q for suite %q after %q", child, parent, previous)
		}
		previous = child
	}
	if err := RemoveScratchHome(parent); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(previous); !os.IsNotExist(err) {
		t.Fatalf("helper home survived parent cleanup: %v", err)
	}
}

func TestScratchHomeCleanupHandlesReadOnlyModuleDirectories(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Unix directory write permissions")
	}
	home, outside := t.TempDir(), t.TempDir()
	mod := filepath.Join(home, "go", "pkg", "mod", "fixture")
	if err := os.MkdirAll(mod, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(mod, "go.mod"), nil, 0o444); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(mod, "link")); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(outside, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(mod, 0o555); err != nil {
		t.Fatal(err)
	}
	if err := RemoveScratchHome(home); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(home); !os.IsNotExist(err) {
		t.Fatalf("scratch home survived cleanup: %v", err)
	}
	if info, err := os.Stat(outside); err != nil || info.Mode().Perm() != 0o750 {
		t.Fatalf("cleanup changed a symlink target: %v, %v", info, err)
	}
}
