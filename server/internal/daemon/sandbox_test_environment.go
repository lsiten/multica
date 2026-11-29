package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"time"

	"github.com/multica-ai/multica/server/internal/cli"
	"github.com/multica-ai/multica/server/internal/sandboxtest"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

type sandboxTestProviderSettings struct {
	Endpoint       string   `json:"endpoint"`
	APIKey         string   `json:"api_key"`
	Image          string   `json:"image"`
	UseServerProxy bool     `json:"use_server_proxy"`
	Disabled       bool     `json:"disabled"`
	E2EDisabled    bool     `json:"e2e_disabled"`
	Managed        bool     `json:"managed"`
	DockerEndpoint string   `json:"docker_endpoint,omitempty"`
	WebOrigins     []string `json:"web_origins,omitempty"`
}

func (d *Daemon) detectSandboxTestEnvironment(ctx context.Context) protocol.SandboxTestEnvironment {
	status := d.sandboxTestEnvironment(ctx)
	if d.rootCtx == nil || status.Disabled || status.Install == "running" || status.Install == "failed" || status.Install == "interrupted" {
		return status
	}
	if status.Docker == "ready" && status.OpenSandbox == "unconfigured" {
		if err := d.queueSandboxTestEnvironment(ctx, false); err == nil {
			install := d.sandboxInstallStatus()
			status.Install, status.InstallError = install.Status, install.Error
		}
	} else if status.E2E == "needs_self_check" || (status.Managed && status.OpenSandbox == "unavailable" && status.Docker == "ready") {
		go d.startAvailableSandboxTesting(d.rootCtx)
	}
	return status
}

func (d *Daemon) sandboxTestEnvironment(ctx context.Context) protocol.SandboxTestEnvironment {
	status := protocol.SandboxTestEnvironment{
		OS: runtime.GOOS, Architecture: runtime.GOARCH,
		Docker: "missing", OpenSandbox: "unconfigured", E2E: "waiting_for_sandbox",
	}
	status.DeviceSetup = d.deviceSetupStatus()
	status.DeviceDependencies = d.deviceDependencies(ctx)
	install := d.sandboxInstallStatus()
	status.Install = install.Status
	status.InstallError = install.Error
	settings, err := d.readSandboxTestProviderSettings()
	if _, err := sandboxtest.DockerExecutable(); err == nil {
		status.Docker = "unavailable"
		dockerCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
		docker, err := d.openSandboxDockerEndpoint(dockerCtx, settings.DockerEndpoint)
		if err == nil {
			engine, err := docker.ProbeEngine(dockerCtx)
			if err == nil && len(engine.Version) > 0 && len(engine.Version) < 128 {
				status.Docker = "ready"
				status.DockerVersion = engine.Version
				status.DockerMemory = engine.MemoryBytes
			}
		}
		cancel()
	}
	if errors.Is(err, os.ErrNotExist) {
		return status
	}
	if err != nil {
		status.OpenSandbox = "invalid_config"
		return status
	}
	status.Endpoint = settings.Endpoint
	status.HasAPIKey = settings.APIKey != ""
	status.E2EImage = settings.Image
	status.UseServerProxy = settings.UseServerProxy
	status.Disabled = settings.Disabled
	status.E2EDisabled = settings.E2EDisabled
	status.Managed = settings.Managed
	status.WebOrigins = settings.WebOrigins
	if settings.Disabled {
		status.OpenSandbox = "disabled"
		return status
	}
	if settings.Endpoint == "" {
		return status
	}
	client, err := settings.client()
	if err != nil {
		status.OpenSandbox = "invalid_config"
		return status
	}
	probeCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if err := client.CheckConnection(probeCtx); err != nil {
		status.OpenSandbox = "unavailable"
		return status
	}
	status.OpenSandbox = "ready"
	if settings.E2EDisabled {
		status.E2E = "disabled"
		return status
	}
	status.E2E = "needs_self_check"
	if checkedAt := d.sandboxTestCheckedAt(settings); checkedAt != nil {
		status.E2E = "ready"
		status.CheckedAt = checkedAt
	}
	return status
}

func (settings sandboxTestProviderSettings) client() (*sandboxtest.Client, error) {
	return sandboxtest.NewClient(sandboxtest.Config{
		Endpoint: settings.Endpoint, APIKey: settings.APIKey, Image: settings.Image, UseServerProxy: settings.UseServerProxy,
	})
}

func (d *Daemon) checkSandboxTestEnvironment(ctx context.Context) (protocol.SandboxTestEnvironment, error) {
	if !d.sandboxExecutionMu.TryLock() {
		return protocol.SandboxTestEnvironment{}, errSandboxTestBusy
	}
	defer d.sandboxExecutionMu.Unlock()
	settings, err := d.readSandboxTestProviderSettings()
	if err != nil {
		return protocol.SandboxTestEnvironment{}, fmt.Errorf("read OpenSandbox settings: %w", err)
	}
	if settings.Disabled || settings.E2EDisabled {
		return protocol.SandboxTestEnvironment{}, errSandboxTestDisabled
	}
	client, err := settings.client()
	if err != nil {
		return protocol.SandboxTestEnvironment{}, err
	}
	checkCtx, cancel := context.WithTimeout(ctx, 25*time.Second)
	defer cancel()
	result, err := client.Check(checkCtx)
	if err != nil {
		return protocol.SandboxTestEnvironment{}, fmt.Errorf("OpenSandbox browser self-check failed: %w", err)
	}
	if result.ExitCode != 0 {
		return protocol.SandboxTestEnvironment{}, fmt.Errorf("%w: exit status %d", errSandboxTestCheck, result.ExitCode)
	}
	if err := d.recordSandboxTestCheck(settings, time.Now()); err != nil {
		return protocol.SandboxTestEnvironment{}, err
	}
	return d.sandboxTestEnvironment(ctx), nil
}

func (d *Daemon) readSandboxTestProviderSettings() (sandboxTestProviderSettings, error) {
	var settings sandboxTestProviderSettings
	root, err := cli.ProfileDir(d.cfg.Profile)
	if err != nil {
		return settings, err
	}
	data, err := os.ReadFile(filepath.Join(root, "sandbox-test-provider.json"))
	if err != nil {
		return settings, err
	}
	if err := json.Unmarshal(data, &settings); err != nil {
		return sandboxTestProviderSettings{}, err
	}
	return settings, nil
}
