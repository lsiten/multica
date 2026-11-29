package daemon

import (
	"context"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/cli"
	"github.com/stretchr/testify/require"
)

func TestSandboxStartsWhenDockerBecomesReadyAfterDaemonStartup(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the fixture uses a shell executable")
	}
	root := t.TempDir()
	t.Setenv(cli.TaskConfigRootEnv, filepath.Join(root, "config"))
	t.Setenv("PATH", root)
	t.Setenv("DOCKER_CONTEXT", "")
	t.Setenv("DOCKER_HOST", "unix:///fixture/docker.sock")
	t.Setenv("MULTICA_TEST_DOCKER_STATE", root)
	script := `#!/bin/sh
shift 2
case "$1" in
  info)
    if [ ! -f "$MULTICA_TEST_DOCKER_STATE/online" ]; then
      : > "$MULTICA_TEST_DOCKER_STATE/probed"
      exit 1
    fi
    printf 'linux 29.5.2 2147483648\n';;
  image|start) ;;
  container) printf '%s\n' "${5#name=^/}";;
  inspect) printf '%s\n' "$4";;
  port) printf '127.0.0.1:49517\n';;
  *) exit 2;;
esac
`
	require.NoError(t, os.WriteFile(filepath.Join(root, "docker"), []byte(script), 0700))
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	d := &Daemon{rootCtx: ctx, logger: slog.Default()}
	require.NoError(t, d.saveSandboxTestProvider(sandboxTestProviderSettings{E2EDisabled: true}))
	done := make(chan struct{})
	go func() { defer close(done); d.startSandboxWhenDockerAvailable(ctx, 10*time.Millisecond) }()
	require.Eventually(t, func() bool {
		_, err := os.Stat(filepath.Join(root, "probed"))
		return err == nil
	}, time.Second, 5*time.Millisecond)
	require.NoError(t, os.WriteFile(filepath.Join(root, "online"), nil, 0600))
	select {
	case <-done:
	case <-ctx.Done():
		t.Fatal("automatic startup did not finish after Docker became ready")
	}
	settings, err := d.readSandboxTestProviderSettings()
	require.NoError(t, err)
	require.True(t, settings.Managed)
	require.True(t, settings.E2EDisabled)
	require.Equal(t, "http://127.0.0.1:49517", settings.Endpoint)
}

func TestSandboxColimaReusesInstalledToolsWithoutHomebrew(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the fixture exercises a macOS shell command")
	}
	root := t.TempDir()
	t.Setenv("COLIMA_HOME", root)
	argsPath := filepath.Join(root, "start-args")
	t.Setenv("MULTICA_TEST_COLIMA_ARGS", argsPath)
	colima := filepath.Join(root, "colima")
	require.NoError(t, os.WriteFile(colima, []byte("#!/bin/sh\nprintf '%s\\n' \"$@\" > \"$MULTICA_TEST_COLIMA_ARGS\"\n"), 0700))
	find := func(name string) (string, error) {
		switch name {
		case "colima":
			return colima, nil
		case "docker":
			return filepath.Join(root, "docker"), nil
		default:
			return "", exec.ErrNotFound
		}
	}

	endpoint, err := installSandboxColima(t.Context(), find)
	require.NoError(t, err)
	require.Equal(t, "unix://"+filepath.Join(root, "multica-e2e", "docker.sock"), endpoint)
	args, err := os.ReadFile(argsPath)
	require.NoError(t, err)
	require.Equal(t, []string{"start", "multica-e2e", "--activate=false", "--runtime=docker", "--cpus=1", "--memory=2", "--disk=25"}, strings.Fields(string(args)))
}
