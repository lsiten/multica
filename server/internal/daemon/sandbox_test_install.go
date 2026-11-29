package daemon

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"time"

	e2erunner "github.com/multica-ai/multica/server/deploy/e2e-runner"
	"github.com/multica-ai/multica/server/internal/cli"
	"github.com/multica-ai/multica/server/internal/sandboxtest"
)

var (
	errSandboxInstallPending = errors.New("sandbox setup is running")
	errSandboxDaemonStopped  = errors.New("sandbox runtime is shutting down")
)

type sandboxTestInstall struct {
	Status string `json:"status"`
	Error  string `json:"error,omitempty"`
}

type sandboxManagedKey struct {
	Key string `json:"key"`
}

func (d *Daemon) sandboxInstallStatus() sandboxTestInstall {
	d.sandboxProvisionMu.Lock()
	defer d.sandboxProvisionMu.Unlock()
	if d.sandboxProvision != nil {
		return *d.sandboxProvision
	}
	root, err := cli.ProfileDir(d.cfg.Profile)
	if err != nil {
		return sandboxTestInstall{}
	}
	data, err := os.ReadFile(filepath.Join(root, "sandbox-test-install.json"))
	if err != nil {
		return sandboxTestInstall{}
	}
	var install sandboxTestInstall
	if json.Unmarshal(data, &install) != nil {
		return sandboxTestInstall{}
	}
	if install.Status == "running" {
		install.Status = "interrupted"
	}
	return install
}

func (d *Daemon) openManagedSandboxDocker(ctx context.Context) (sandboxtest.Docker, error) {
	settings, err := d.readSandboxTestProviderSettings()
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return sandboxtest.Docker{}, err
	}
	return d.openSandboxDockerEndpoint(ctx, settings.DockerEndpoint)
}

func (d *Daemon) openSandboxDockerEndpoint(ctx context.Context, endpoint string) (sandboxtest.Docker, error) {
	root, err := cli.ProfileDir(d.cfg.Profile)
	if err != nil {
		return sandboxtest.Docker{}, err
	}
	identity := sha256.Sum256([]byte(root))
	return sandboxtest.OpenDocker(ctx, sandboxtest.DockerOptions{Owner: hex.EncodeToString(identity[:12]), Endpoint: endpoint})
}

func (d *Daemon) installSandboxTestEnvironment(ctx context.Context) error {
	settings, err := d.readSandboxTestProviderSettings()
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if !canStartManagedSandbox(settings) {
		return errors.New("clear the external OpenSandbox configuration before installing a managed service")
	}
	return d.queueSandboxTestEnvironment(ctx, true)
}

func (d *Daemon) queueSandboxTestEnvironment(ctx context.Context, allowEngineInstall bool) error {
	if d.rootCtx == nil || d.rootCtx.Err() != nil {
		return errSandboxDaemonStopped
	}
	d.sandboxProvisionMu.Lock()
	defer d.sandboxProvisionMu.Unlock()
	if d.sandboxProvision != nil {
		return nil
	}
	if !allowEngineInstall {
		settings, err := d.readSandboxTestProviderSettings()
		if err == nil && (!canStartManagedSandbox(settings) || settings.Disabled) {
			return nil
		}
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	root, err := cli.ProfileDir(d.cfg.Profile)
	if err != nil {
		return err
	}
	path := filepath.Join(root, "sandbox-test-install.json")
	install := sandboxTestInstall{Status: "running"}
	if err := writeSandboxTestState(path, install); err != nil {
		return err
	}
	d.sandboxProvision = &install
	go d.runSandboxTestInstall(d.rootCtx, path, allowEngineInstall)
	return nil
}

func (d *Daemon) runSandboxTestInstall(ctx context.Context, path string, allowEngineInstall bool) {
	ctx, cancel := context.WithTimeout(ctx, 20*time.Minute)
	defer cancel()
	docker, err := d.openManagedSandboxDocker(ctx)
	if allowEngineInstall {
		docker, err = d.prepareSandboxDocker(ctx)
	}
	if err == nil {
		err = docker.PrepareImages(ctx)
	}
	if err == nil {
		_, err = d.startManagedSandbox(ctx, docker, allowEngineInstall)
	}
	if err == nil {
		err = d.checkReadySandbox(ctx)
	}
	result := sandboxTestInstall{Status: "completed"}
	if err != nil {
		result = sandboxTestInstall{Status: "failed", Error: err.Error()}
	}
	d.sandboxProvisionMu.Lock()
	defer d.sandboxProvisionMu.Unlock()
	if err := writeSandboxTestState(path, result); err != nil {
		d.logger.Warn("could not persist sandbox setup status", "error", err)
	}
	d.sandboxProvision = nil
}

func (d *Daemon) startSandboxWhenDockerAvailable(ctx context.Context, interval time.Duration) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for d.startAvailableSandboxTesting(ctx) {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

// Returns true while an eligible profile is waiting for its local Docker engine.
func (d *Daemon) startAvailableSandboxTesting(ctx context.Context) bool {
	startCtx, cancel := context.WithTimeout(ctx, time.Minute)
	defer cancel()
	d.sandboxProvisionMu.Lock()
	if d.sandboxProvision != nil {
		d.sandboxProvisionMu.Unlock()
		return false
	}
	settings, err := d.readSandboxTestProviderSettings()
	missing := errors.Is(err, os.ErrNotExist)
	prepare := false
	waitingForDocker := false
	if missing || (err == nil && canStartManagedSandbox(settings) && !settings.Disabled) {
		waitingForDocker = true
		docker, dockerErr := d.openManagedSandboxDocker(startCtx)
		if dockerErr == nil {
			probe, stopProbe := context.WithTimeout(startCtx, 3*time.Second)
			_, engineErr := docker.ProbeEngine(probe)
			stopProbe()
			if engineErr == nil {
				waitingForDocker = false
				if docker.HasImages(startCtx) {
					settings, err = d.startManagedSandbox(startCtx, docker, false)
				} else {
					prepare = true
				}
			}
		}
	}
	d.sandboxProvisionMu.Unlock()
	if prepare {
		if err := d.queueSandboxTestEnvironment(ctx, false); err != nil {
			d.logger.Debug("automatic sandbox setup was not queued", "error", err)
		}
		return false
	}
	if waitingForDocker {
		return true
	}
	if err == nil && settings.Endpoint != "" && !settings.Disabled && !settings.E2EDisabled && d.sandboxTestCheckedAt(settings) == nil {
		if err := d.checkReadySandbox(startCtx); err != nil {
			d.logger.Debug("sandbox startup self-check did not pass", "error", err)
		}
	}
	return false
}

func canStartManagedSandbox(settings sandboxTestProviderSettings) bool {
	return settings.Managed || settings.Endpoint == ""
}

func (d *Daemon) startManagedSandbox(ctx context.Context, docker sandboxtest.Docker, enableTests bool) (sandboxTestProviderSettings, error) {
	root, err := cli.ProfileDir(d.cfg.Profile)
	if err != nil {
		return sandboxTestProviderSettings{}, err
	}
	keyPath := filepath.Join(root, "sandbox-test-managed-key.json")
	var key sandboxManagedKey
	data, err := os.ReadFile(keyPath)
	switch {
	case errors.Is(err, os.ErrNotExist):
		key.Key = rand.Text()
		if err := writeSandboxTestState(keyPath, key); err != nil {
			return sandboxTestProviderSettings{}, err
		}
	case err != nil:
		return sandboxTestProviderSettings{}, err
	case json.Unmarshal(data, &key) != nil || len(key.Key) < 16:
		return sandboxTestProviderSettings{}, errors.New("invalid managed OpenSandbox credential")
	}
	endpoint, err := docker.Start(ctx, key.Key)
	if err != nil {
		return sandboxTestProviderSettings{}, err
	}
	settings := sandboxTestProviderSettings{
		Endpoint: endpoint, APIKey: key.Key, Image: e2erunner.Image, UseServerProxy: true, Managed: true, DockerEndpoint: docker.EngineEndpoint(),
	}
	if previous, err := d.readSandboxTestProviderSettings(); err == nil {
		settings.E2EDisabled = previous.E2EDisabled && !enableTests
		settings.WebOrigins = previous.WebOrigins
	}
	return settings, d.saveSandboxTestProvider(settings)
}

func (d *Daemon) checkReadySandbox(ctx context.Context) error {
	settings, err := d.readSandboxTestProviderSettings()
	if err != nil {
		return err
	}
	client, err := settings.client()
	if err != nil {
		return err
	}
	readyCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	ticker := time.NewTicker(250 * time.Millisecond)
	defer ticker.Stop()
	for {
		if client.CheckConnection(readyCtx) == nil {
			if settings.E2EDisabled {
				return nil
			}
			_, err := d.checkSandboxTestEnvironment(ctx)
			return err
		}
		select {
		case <-readyCtx.Done():
			return readyCtx.Err()
		case <-ticker.C:
		}
	}
}
