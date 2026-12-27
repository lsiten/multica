// Copyright 2026 Multica. All rights reserved.

package testutil

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
)

// EnvTB is the part of testing.T needed to redirect environment variables.
type EnvTB interface {
	Helper()
	Setenv(key, value string)
}

// ScratchRootEnv is deliberately outside MULTICA_: agent launches strip the
// daemon's private variables before re-executing a test binary.
const ScratchRootEnv = "GO_TEST_MULTICA_SCRATCH_ROOT"

// NewScratchHome gives every process a private home. Re-executed helpers can
// exit via os.Exit or be killed, so the outermost suite owns their directories
// too. A helper only ever removes the fresh directory it created.
func NewScratchHome(pattern string) (string, error) {
	root := os.Getenv(ScratchRootEnv)
	home, err := os.MkdirTemp(root, pattern)
	if err != nil {
		return "", fmt.Errorf("create scratch home: %w", err)
	}
	if root == "" {
		// A fixture may change working directory before launching its helper.
		abs, err := filepath.Abs(home)
		if err == nil {
			err = os.Setenv(ScratchRootEnv, abs)
		}
		if err != nil {
			_ = os.RemoveAll(home)
			return "", fmt.Errorf("export scratch home root: %w", err)
		}
	}
	return home, nil
}

// RemoveScratchHome retries a failed cleanup when a nested Go command left
// read-only module directories. Only change directory modes inside this home.
func RemoveScratchHome(home string) error {
	if err := os.RemoveAll(home); !errors.Is(err, fs.ErrPermission) {
		return err
	}
	root, err := os.OpenRoot(home)
	if err != nil {
		return err
	}
	err = fs.WalkDir(root.FS(), ".", func(path string, entry fs.DirEntry, err error) error {
		if err != nil || !entry.IsDir() || entry.Type()&(fs.ModeSymlink|fs.ModeIrregular) != 0 {
			return err
		}
		return root.Chmod(path, 0o700)
	})
	root.Close()
	if err != nil {
		return err
	}
	return os.RemoveAll(home)
}

// IsolateUserHome creates and installs a process-wide scratch home. Callers
// must exit without running tests when this returns an error: continuing would
// let home-relative test writes reach the user's real files.
func IsolateUserHome(pattern string) (string, error) {
	home, err := NewScratchHome(pattern)
	if err != nil {
		return "", err
	}
	cleanupError := func(err error) (string, error) {
		_ = os.RemoveAll(home)
		return "", err
	}
	for _, key := range []string{"HOME", "USERPROFILE"} {
		if err := os.Setenv(key, home); err != nil {
			return cleanupError(fmt.Errorf("set %s: %w", key, err))
		}
	}
	resolved, err := os.UserHomeDir()
	if err != nil {
		return cleanupError(fmt.Errorf("verify scratch home: %w", err))
	}
	if filepath.Clean(resolved) != filepath.Clean(home) {
		return cleanupError(fmt.Errorf("verify scratch home: os.UserHomeDir returned %q, want %q", resolved, home))
	}
	return home, nil
}

// RedirectUserHome points both home environment variables at dir. Go reads
// HOME on Unix and USERPROFILE on Windows, so tests must always set the pair.
func RedirectUserHome(t EnvTB, dir string) {
	t.Helper()
	t.Setenv("HOME", dir)
	t.Setenv("USERPROFILE", dir)
}
