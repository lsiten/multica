package daemon

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"time"

	"github.com/multica-ai/multica/server/internal/sandboxtest"
)

var (
	errSandboxHomebrewRequired = errors.New("install Homebrew or connect an existing OpenSandbox service")
	errSandboxAdminRequired    = errors.New("install Docker Engine from an administrator terminal or connect an existing OpenSandbox service")
	errSandboxDockerAccess     = errors.New("the runtime cannot access Docker Engine; grant it access or connect an existing OpenSandbox service")
	errSandboxUnsupportedHost  = errors.New("connect an existing OpenSandbox service or configure a supported Linux Docker environment")
)

func (d *Daemon) prepareSandboxDocker(ctx context.Context) (sandboxtest.Docker, error) {
	probeCtx, cancel := context.WithTimeout(ctx, 4*time.Second)
	docker, err := d.openManagedSandboxDocker(probeCtx)
	if err == nil {
		_, err = docker.ProbeEngine(probeCtx)
	}
	cancel()
	if err == nil {
		return docker, nil
	}
	var endpoint string
	switch runtime.GOOS {
	case "darwin":
		endpoint, err = installSandboxColima(ctx, sandboxMacCommand)
	case "linux":
		endpoint, err = installSandboxLinuxEngine(ctx)
	default:
		err = errSandboxUnsupportedHost
	}
	if err != nil {
		return sandboxtest.Docker{}, err
	}
	docker, err = d.openSandboxDockerEndpoint(ctx, endpoint)
	if err != nil {
		return sandboxtest.Docker{}, err
	}
	if _, err := docker.ProbeEngine(ctx); err != nil {
		return sandboxtest.Docker{}, fmt.Errorf("%w: %w", errSandboxDockerAccess, err)
	}
	return docker, nil
}

func installSandboxColima(ctx context.Context, find func(string) (string, error)) (string, error) {
	for _, name := range []string{"colima", "docker"} {
		if _, err := find(name); err == nil {
			continue
		}
		brew, err := find("brew")
		if err != nil {
			return "", errSandboxHomebrewRequired
		}
		if err := runSandboxEngineSetup(ctx, brew, "install", name); err != nil {
			return "", err
		}
	}
	colima, err := find("colima")
	if err != nil {
		return "", err
	}
	const profile = "multica-e2e"
	if err := runSandboxEngineSetup(ctx, colima, "start", profile, "--activate=false", "--runtime=docker",
		"--cpus=1", "--memory=2", "--disk=25"); err != nil {
		return "", err
	}
	root := os.Getenv("COLIMA_HOME")
	if root == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return "", err
		}
		root = filepath.Join(home, ".colima")
	}
	return (&url.URL{Scheme: "unix", Path: filepath.Join(root, profile, "docker.sock")}).String(), nil
}

func sandboxMacCommand(name string) (string, error) {
	if path, err := exec.LookPath(name); err == nil {
		return path, nil
	}
	for _, bin := range []string{"/opt/homebrew/bin", "/usr/local/bin"} {
		if path, err := exec.LookPath(filepath.Join(bin, name)); err == nil {
			return path, nil
		}
	}
	return "", exec.ErrNotFound
}

func installSandboxLinuxEngine(ctx context.Context) (string, error) {
	const endpoint = "unix:///var/run/docker.sock"
	admin := func(path string, args ...string) error { return runSandboxEngineSetup(ctx, path, args...) }
	if os.Geteuid() != 0 {
		sudo, err := exec.LookPath("sudo")
		if err != nil || runSandboxEngineSetup(ctx, sudo, "-n", "--", "/usr/bin/true") != nil {
			return "", errSandboxAdminRequired
		}
		admin = func(path string, args ...string) error {
			return runSandboxEngineSetup(ctx, sudo, append([]string{"-n", "--", path}, args...)...)
		}
	}
	if _, err := exec.LookPath("dockerd"); err != nil {
		release, err := os.ReadFile("/etc/os-release")
		if err != nil {
			return "", err
		}
		debian := slices.ContainsFunc(strings.Split(string(release), "\n"), func(line string) bool {
			value, ok := strings.CutPrefix(line, "ID=")
			return ok && slices.Contains([]string{"debian", "ubuntu"}, strings.Trim(value, "\"'"))
		})
		if !debian {
			return "", errSandboxUnsupportedHost
		}
		if err := admin("/usr/bin/apt-get", "update"); err != nil {
			return "", err
		}
		if err := admin("/usr/bin/apt-get", "install", "--no-install-recommends", "-y", "docker.io"); err != nil {
			return "", err
		}
	}
	if err := admin("/usr/bin/systemctl", "start", "docker.service"); err != nil {
		return "", err
	}
	return endpoint, nil
}

func runSandboxEngineSetup(ctx context.Context, executable string, args ...string) error {
	output, err := exec.CommandContext(ctx, executable, args...).CombinedOutput()
	if err != nil {
		message := strings.TrimSpace(string(output))
		if len(message) > 1600 {
			message = message[len(message)-1600:]
		}
		return fmt.Errorf("%s: %s: %w", filepath.Base(executable), message, err)
	}
	return nil
}
