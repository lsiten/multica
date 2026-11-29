package sandboxtest

import (
	"archive/tar"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"

	e2erunner "github.com/multica-ai/multica/server/deploy/e2e-runner"
)

const (
	managedServerImage = "opensandbox/server:release-1.2.1"
	managedExecdImage  = "opensandbox/execd:release-1.2.1"
	managedEgressImage = "opensandbox/egress:release-1.2.1"
	ownerLabel         = "ai.multica.opensandbox.owner"
)

var (
	ErrDockerContext = errors.New("managed OpenSandbox requires a local Docker context")
	ErrDockerOwner   = errors.New("OpenSandbox container name is already in use")
	ErrDockerPort    = errors.New("OpenSandbox did not publish a loopback port")
	ErrDockerOS      = errors.New("managed OpenSandbox requires a Docker Engine running Linux containers")
)

type Docker struct {
	path string
	name string
	ref  []string
}

type DockerOptions struct {
	Owner    string
	Endpoint string
}

// OpenDocker pins a local daemon endpoint for the lifetime of an operation.
func OpenDocker(ctx context.Context, options DockerOptions) (Docker, error) {
	path, err := DockerExecutable()
	if err != nil {
		return Docker{}, fmt.Errorf("locate Docker: %w", err)
	}
	docker := Docker{path: path, name: "multica-opensandbox-" + options.Owner}
	endpoint := options.Endpoint
	if endpoint == "" {
		endpoint = os.Getenv("DOCKER_HOST")
		if endpoint == "" || os.Getenv("DOCKER_CONTEXT") != "" {
			endpoint, err = docker.command(ctx, nil, "context", "inspect", "--format", `{{(index .Endpoints "docker").Host}}`)
			if err != nil {
				return Docker{}, err
			}
		}
	}
	if !localDockerEndpoint(runtime.GOOS, endpoint) {
		return Docker{}, ErrDockerContext
	}
	docker.ref = []string{"--host", endpoint}
	return docker, nil
}

func localDockerEndpoint(platform, endpoint string) bool {
	parsed, err := url.Parse(endpoint)
	if err != nil || parsed.Host != "" || parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" {
		return false
	}
	if parsed.Scheme == "unix" {
		return strings.HasPrefix(parsed.Path, "/") && !strings.HasPrefix(parsed.Path, "//")
	}
	if platform == "windows" && parsed.Scheme == "npipe" {
		pipe, ok := strings.CutPrefix(parsed.Path, "//./pipe/")
		return ok && pipe != "" && pipe != "." && pipe != ".." && !strings.ContainsAny(pipe, `/\`)
	}
	return false
}

func DockerExecutable() (string, error) {
	path, err := exec.LookPath("docker")
	if err == nil || runtime.GOOS != "darwin" {
		return path, err
	}
	for _, bin := range []string{"/opt/homebrew/bin", "/usr/local/bin"} {
		if path, err := exec.LookPath(filepath.Join(bin, "docker")); err == nil {
			return path, nil
		}
	}
	return "", err
}

func (d Docker) EngineEndpoint() string { return d.ref[1] }

type EngineInfo struct {
	Version     string
	MemoryBytes int64
}

func (d Docker) ProbeEngine(ctx context.Context) (EngineInfo, error) {
	result, err := d.command(ctx, nil, "info", "--format", "{{.OSType}} {{.ServerVersion}} {{.MemTotal}}")
	if err != nil {
		return EngineInfo{}, err
	}
	fields := strings.Fields(result)
	if len(fields) != 3 || fields[0] != "linux" {
		return EngineInfo{}, ErrDockerOS
	}
	memory, err := strconv.ParseInt(fields[2], 10, 64)
	if err != nil {
		return EngineInfo{}, fmt.Errorf("read Docker engine memory: %w", err)
	}
	return EngineInfo{Version: fields[1], MemoryBytes: memory}, nil
}

// HasImages detects whether the managed provider can start without downloading anything.
func (d Docker) HasImages(ctx context.Context) bool {
	_, err := d.command(ctx, nil, "image", "inspect", managedServerImage, managedExecdImage, managedEgressImage, e2erunner.Image)
	return err == nil
}

// PrepareImages obtains the exact managed components after installation is approved.
func (d Docker) PrepareImages(ctx context.Context) error {
	for _, image := range []string{managedServerImage, managedExecdImage, managedEgressImage} {
		if _, err := d.command(ctx, nil, "image", "inspect", image); err == nil {
			continue
		}
		if _, err := d.command(ctx, nil, "pull", image); err != nil {
			return err
		}
	}
	if _, err := d.command(ctx, nil, "image", "inspect", e2erunner.Image); err == nil {
		return nil
	}
	buildContext, err := runnerBuildContext()
	if err != nil {
		return err
	}
	_, err = d.command(ctx, bytes.NewReader(buildContext), "build", "--tag", e2erunner.Image, "-")
	return err
}

// Start reuses this profile's service or creates it from already prepared images.
func (d Docker) Start(ctx context.Context, apiKey string) (string, error) {
	owned, err := d.ownsContainer(ctx)
	if err != nil {
		return "", err
	}
	if !owned {
		if err := d.create(ctx, apiKey); err != nil {
			return "", err
		}
	}
	if _, err := d.command(ctx, nil, "start", d.name); err != nil {
		return "", err
	}
	return d.Endpoint(ctx)
}

func (d Docker) Endpoint(ctx context.Context) (string, error) {
	endpoint, err := d.command(ctx, nil, "port", d.name, "8090/tcp")
	if err != nil {
		return "", err
	}
	host, port, err := net.SplitHostPort(endpoint)
	if err != nil || host != "127.0.0.1" || port == "" {
		return "", ErrDockerPort
	}
	return "http://" + endpoint, nil
}

func (d Docker) Stop(ctx context.Context) error {
	owned, err := d.ownsContainer(ctx)
	if err != nil || !owned {
		return err
	}
	_, err = d.command(ctx, nil, "stop", d.name)
	return err
}

func (d Docker) ownsContainer(ctx context.Context) (bool, error) {
	inspection, err := d.command(ctx, nil, "container", "ls", "--all", "--filter", "name=^/"+d.name+"$", "--format", "{{.Names}}")
	if err != nil || inspection == "" {
		return false, err
	}
	owner, err := d.command(ctx, nil, "inspect", "--format", `{{index .Config.Labels "`+ownerLabel+`"}}`, d.name)
	if err != nil {
		return false, err
	}
	if owner != d.name {
		return false, ErrDockerOwner
	}
	return true, nil
}

func (d Docker) create(ctx context.Context, apiKey string) (err error) {
	if _, err := d.command(ctx, nil, "create", "--pull=never", "--name", d.name, "--label", ownerLabel+"="+d.name,
		"--restart", "on-failure:3",
		"--add-host", "host.docker.internal:host-gateway",
		"--publish", "127.0.0.1::8090", "--mount", "type=bind,source=/var/run/docker.sock,target=/var/run/docker.sock",
		managedServerImage, "--config", "/etc/opensandbox/config.toml"); err != nil {
		return err
	}
	defer func() {
		if err != nil {
			cleanupCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), cleanupTimeout)
			defer cancel()
			_, cleanupErr := d.command(cleanupCtx, nil, "rm", d.name)
			err = errors.Join(err, cleanupErr)
		}
	}()
	config := []byte(fmt.Sprintf(managedDockerConfig, apiKey, managedExecdImage, managedEgressImage))
	var buffer bytes.Buffer
	archive := tar.NewWriter(&buffer)
	err = writeTarFile(archive, "config.toml", config, 0400)
	if err = errors.Join(err, archive.Close()); err != nil {
		return err
	}
	_, err = d.command(ctx, &buffer, "cp", "-", d.name+":/etc/opensandbox/")
	return err
}

func (d Docker) command(ctx context.Context, input io.Reader, args ...string) (string, error) {
	cmd := exec.CommandContext(ctx, d.path, append(append([]string{}, d.ref...), args...)...)
	if len(d.ref) > 0 {
		cmd.Env = []string{}
		for _, variable := range os.Environ() {
			if !strings.HasPrefix(variable, "DOCKER_HOST=") && !strings.HasPrefix(variable, "DOCKER_CONTEXT=") {
				cmd.Env = append(cmd.Env, variable)
			}
		}
	}
	cmd.Stdin = input
	output, err := cmd.CombinedOutput()
	if err != nil {
		message := strings.TrimSpace(string(output))
		if len(message) > 2048 {
			message = message[len(message)-2048:]
		}
		return "", fmt.Errorf("Docker %s: %s: %w", args[0], message, err)
	}
	return strings.TrimSpace(string(output)), nil
}

func runnerBuildContext() ([]byte, error) {
	var buffer bytes.Buffer
	archive := tar.NewWriter(&buffer)
	err := fs.WalkDir(e2erunner.BuildContext, ".", func(path string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil || entry.IsDir() {
			return walkErr
		}
		data, err := e2erunner.BuildContext.ReadFile(path)
		if err != nil {
			return err
		}
		return writeTarFile(archive, path, data, 0644)
	})
	err = errors.Join(err, archive.Close())
	return buffer.Bytes(), err
}

func writeTarFile(archive *tar.Writer, path string, data []byte, mode int64) error {
	if err := archive.WriteHeader(&tar.Header{Name: path, Mode: mode, Size: int64(len(data))}); err != nil {
		return err
	}
	_, err := archive.Write(data)
	return err
}
