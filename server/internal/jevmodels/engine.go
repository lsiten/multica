package jevmodels

import (
	"context"
	_ "embed"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/multica-ai/multica/server/internal/daemon/processtree"
)

//go:embed worker.py
var workerSource []byte

func engineWheel(version string) (string, bool) {
	switch version {
	case EngineVersion:
		return "https://files.pythonhosted.org/packages/a7/bf/1df77c3ed44320d2b81083b2f30dc9d8d1a35978ac7eca4fb98302ad5f69/decider_ai-1.10.0-py3-none-any.whl#sha256=65f2e3134790994f891f605c0353381e4fb7cd1d331774cf1df39acfdd11484b", true
	case legacyEngineVersion:
		return "https://files.pythonhosted.org/packages/59/46/72898a32aca3ed95d3807304c10d3635d0448d00a4f68ed878e7de4d0571/decider_ai-1.8.1-py3-none-any.whl#sha256=ac9414054b29a44d34eae1b057844cf8f997e41cf2e8ee952320fb12ba35bb55", true
	default:
		return "", false
	}
}

func (m *Manager) engineDir() string {
	return filepath.Join(m.cfg.engineRoot, "engine-"+m.model.EngineVersion)
}

func (m *Manager) python() string {
	if runtime.GOOS == "windows" {
		return filepath.Join(m.engineDir(), "Scripts", "python.exe")
	}
	return filepath.Join(m.engineDir(), "bin", "python")
}

func (m *Manager) installEngine(ctx context.Context) error {
	m.cfg.engineMu.Lock()
	defer m.cfg.engineMu.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	version := m.model.EngineVersion
	wheel, supported := engineWheel(version)
	if !supported {
		return errors.New("unsupported Jev engine version")
	}
	if marker, err := os.ReadFile(filepath.Join(m.engineDir(), "ready")); err == nil && string(marker) == version {
		return nil
	}
	log, err := os.OpenFile(filepath.Join(m.cfg.RootDir, "install.log"), os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	defer log.Close()
	steps := [][]string{
		{m.cfg.PythonPath, "-I", "-m", "venv", m.engineDir()},
		{m.python(), "-I", "-m", "pip", "--isolated", "install", "--index-url", "https://pypi.org/simple", "--disable-pip-version-check", "--only-binary=:all:", "decider-ai[serve] @ " + wheel},
		{m.python(), "-I", "-c", "import importlib.metadata as m; import decider.serve; assert m.version('decider-ai') == '" + version + "'"},
	}
	for _, args := range steps {
		cmd := exec.Command(args[0], args[1:]...)
		cmd.Env = cleanEnvironment()
		cmd.Stdout = log
		cmd.Stderr = log
		if err = processtree.Run(ctx, cmd, time.Second); err != nil {
			if errors.Is(err, processtree.ErrCleanup) {
				m.mu.Lock()
				m.cleanupErr = errors.Join(m.cleanupErr, err)
				m.mu.Unlock()
			}
			return fmt.Errorf("install Jev engine failed (see daemon model install.log): %w", err)
		}
	}
	return os.WriteFile(filepath.Join(m.engineDir(), "ready"), []byte(version), 0600)
}

func cleanEnvironment() []string {
	var result []string
	for _, entry := range os.Environ() {
		name, _, _ := strings.Cut(entry, "=")
		switch strings.ToUpper(name) {
		case "PATH", "HOME", "USERPROFILE", "SYSTEMROOT", "WINDIR", "TMP", "TEMP", "TMPDIR", "LANG", "LC_ALL", "CUDA_VISIBLE_DEVICES", "LD_LIBRARY_PATH", "DYLD_LIBRARY_PATH", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "SSL_CERT_FILE", "SSL_CERT_DIR":
			result = append(result, entry)
		}
	}
	return result
}
