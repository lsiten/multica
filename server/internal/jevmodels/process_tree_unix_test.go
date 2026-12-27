//go:build !windows

package jevmodels

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestWorkerUsesPinnedOfflineTextEngine(t *testing.T) {
	m := newTestManager(t)
	latest, err := m.child(ModelID, []string{Revision})
	if err != nil {
		t.Fatal(err)
	}
	// The fake interpreter records only the non-secret launch contract.
	// It exits before a server is created and never imports an installed model.
	const interpreter = `#!/bin/sh
set -eu
test "$1" = "-I"
test -f "$2"
test "$HF_HUB_OFFLINE" = "1"
test "$TRANSFORMERS_OFFLINE" = "1"
test "$DECIDER_IMAGES" = "0"
test -n "$MULTICA_JEV_TOKEN"
printf '%s\n' "$DECIDER_MODEL" "$MULTICA_JEV_ENGINE_VERSION" "$DECIDER_DEVICE"
exit 1
`
	for _, manager := range []*Manager{m, latest} {
		if err := os.MkdirAll(filepath.Dir(manager.python()), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(manager.python(), []byte(interpreter), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(manager.modelDir(), 0700); err != nil {
			t.Fatal(err)
		}
		body := []byte("fixture")
		hash := sha256.Sum256(body)
		manager.files = []modelFile{{Name: "model.safetensors", Size: int64(len(body)), SHA256: hex.EncodeToString(hash[:])}}
		if err := os.WriteFile(filepath.Join(manager.modelDir(), "model.safetensors"), body, 0600); err != nil {
			t.Fatal(err)
		}
		if _, err := manager.start(t.Context(), Selection{Device: "cpu"}); err == nil {
			t.Fatal("a stopped interpreter was reported ready")
		}
		log, err := os.ReadFile(filepath.Join(manager.cfg.RootDir, "service.log"))
		if err != nil || string(log) != manager.modelDir()+"\n"+manager.model.EngineVersion+"\ncpu\n" {
			t.Fatalf("unexpected worker environment for %s: %q, %v", manager.model.Revision, log, err)
		}
	}
}

func TestModelEngineCancellationReapsGrandchildHoldingOutput(t *testing.T) {
	root := t.TempDir()
	pidPath := filepath.Join(root, "grandchild.pid")
	script := filepath.Join(root, "fixture-python")
	body := "#!/bin/sh\nsleep 60 &\nchild=$!\necho $child > '" + pidPath + "'\nwait\n"
	if err := os.WriteFile(script, []byte(body), 0700); err != nil {
		t.Fatal(err)
	}
	manager, err := New(t.Context(), Config{RootDir: root, PythonPath: script, PersistInstall: true})
	if err != nil {
		t.Fatal(err)
	}
	defer manager.Close()
	ctx, cancel := context.WithCancel(t.Context())
	result, err := manager.StartInstall(ctx, ModelID)
	if err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(2 * time.Second)
	var pid int
	for time.Now().Before(deadline) {
		raw, readErr := os.ReadFile(pidPath)
		if readErr == nil {
			pid, _ = strconv.Atoi(strings.TrimSpace(string(raw)))
			if pid > 0 {
				break
			}
		}
		time.Sleep(10 * time.Millisecond)
	}
	if pid == 0 {
		cancel()
		t.Fatal("fixture grandchild did not start")
	}
	cancel()
	select {
	case err = <-result:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("cancel result %v", err)
		}
	case <-time.After(4 * time.Second):
		t.Fatal("process tree did not stop")
	}
	if err = manager.Close(); err != nil {
		t.Fatal(err)
	}
	if err = syscall.Kill(pid, 0); !errors.Is(err, syscall.ESRCH) {
		t.Fatalf("grandchild still exists pid=%d: %v", pid, err)
	}
}
