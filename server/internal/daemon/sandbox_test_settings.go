package daemon

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/multica-ai/multica/server/internal/cli"
	"github.com/multica-ai/multica/server/internal/sandboxtest"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

var (
	errSandboxTestDisabled = errors.New("OpenSandbox is disabled")
	errSandboxTestCheck    = errors.New("E2E browser self-check did not pass")
)

type sandboxTestReceipt struct {
	Configuration [32]byte  `json:"configuration"`
	CheckedAt     time.Time `json:"checked_at"`
}

func (d *Daemon) configureSandboxTestProvider(ctx context.Context, request protocol.SandboxTestSettings) error {
	d.sandboxProvisionMu.Lock()
	defer d.sandboxProvisionMu.Unlock()
	if d.sandboxProvision != nil {
		return errSandboxInstallPending
	}
	previous, readErr := d.readSandboxTestProviderSettings()
	settings := sandboxTestProviderSettings{
		Endpoint: request.Endpoint, Image: request.Image, UseServerProxy: request.UseServerProxy, Disabled: request.Disabled, E2EDisabled: request.E2EDisabled,
	}
	for _, value := range request.WebOrigins {
		origin, err := sandboxtest.WebOrigin(strings.TrimSuffix(strings.TrimSpace(value), "/"))
		if err != nil || origin != strings.ToLower(strings.TrimSuffix(strings.TrimSpace(value), "/")) {
			return sandboxtest.ErrInvalidWebTest
		}
		settings.WebOrigins = append(settings.WebOrigins, origin)
	}
	slices.Sort(settings.WebOrigins)
	settings.WebOrigins = slices.Compact(settings.WebOrigins)
	if request.APIKey != nil {
		settings.APIKey = *request.APIKey
	} else if readErr == nil && settings.Endpoint == previous.Endpoint {
		settings.APIKey = previous.APIKey
	}
	if previous.Managed && settings.Endpoint == previous.Endpoint && settings.Image == previous.Image && request.APIKey == nil {
		settings.Managed = true
		settings.UseServerProxy = true
		settings.DockerEndpoint = previous.DockerEndpoint
	}
	if settings.Endpoint != "" {
		if _, err := settings.client(); err != nil {
			return err
		}
	}
	if err := d.saveSandboxTestProvider(settings); err != nil {
		return err
	}
	if previous.Managed && (!settings.Managed || settings.Disabled) {
		go d.stopManagedSandboxWhenIdle(context.WithoutCancel(ctx), previous.DockerEndpoint)
		return nil
	}
	if settings.Managed && previous.Disabled {
		docker, err := d.openManagedSandboxDocker(ctx)
		if err != nil {
			return err
		}
		_, err = d.startManagedSandbox(ctx, docker, false)
		if err != nil {
			return err
		}
	}
	if !settings.Disabled && d.rootCtx != nil {
		go d.startAvailableSandboxTesting(d.rootCtx)
	}
	return nil
}

func (d *Daemon) stopManagedSandboxWhenIdle(ctx context.Context, endpoint string) {
	d.sandboxExecutionMu.Lock()
	defer d.sandboxExecutionMu.Unlock()
	d.sandboxProvisionMu.Lock()
	defer d.sandboxProvisionMu.Unlock()
	if settings, err := d.readSandboxTestProviderSettings(); err == nil && settings.Managed && !settings.Disabled && settings.DockerEndpoint == endpoint {
		return
	}
	stopCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	docker, err := d.openSandboxDockerEndpoint(stopCtx, endpoint)
	if err == nil {
		err = docker.Stop(stopCtx)
	}
	if err != nil {
		d.logger.Warn("could not stop managed OpenSandbox", "error", err)
	}
}

func (d *Daemon) saveSandboxTestProvider(settings sandboxTestProviderSettings) error {
	root, err := cli.ProfileDir(d.cfg.Profile)
	if err != nil {
		return err
	}
	return writeSandboxTestState(filepath.Join(root, "sandbox-test-provider.json"), settings)
}

func (d *Daemon) recordSandboxTestCheck(settings sandboxTestProviderSettings, checkedAt time.Time) error {
	root, err := cli.ProfileDir(d.cfg.Profile)
	if err != nil {
		return err
	}
	config, err := sandboxTestConfiguration(settings)
	if err != nil {
		return err
	}
	return writeSandboxTestState(filepath.Join(root, "sandbox-test-check.json"), sandboxTestReceipt{
		Configuration: sha256.Sum256(config), CheckedAt: checkedAt.UTC(),
	})
}

func (d *Daemon) sandboxTestCheckedAt(settings sandboxTestProviderSettings) *time.Time {
	root, err := cli.ProfileDir(d.cfg.Profile)
	if err != nil {
		return nil
	}
	data, err := os.ReadFile(filepath.Join(root, "sandbox-test-check.json"))
	if err != nil {
		return nil
	}
	config, err := sandboxTestConfiguration(settings)
	if err != nil {
		return nil
	}
	var receipt sandboxTestReceipt
	if json.Unmarshal(data, &receipt) != nil || receipt.Configuration != sha256.Sum256(config) || receipt.CheckedAt.IsZero() {
		return nil
	}
	return &receipt.CheckedAt
}

func sandboxTestConfiguration(settings sandboxTestProviderSettings) ([]byte, error) {
	return json.Marshal(struct {
		Endpoint string
		Image    string
		APIKey   string
		Proxy    bool
	}{settings.Endpoint, settings.Image, settings.APIKey, settings.UseServerProxy})
}

func writeSandboxTestState[T sandboxTestReceipt | sandboxTestProviderSettings | sandboxTestInstall | sandboxManagedKey | protocol.DeviceSetupStatus](destination string, value T) error {
	root := filepath.Dir(destination)
	if err := os.MkdirAll(root, 0700); err != nil {
		return fmt.Errorf("prepare sandbox settings directory: %w", err)
	}
	file, err := os.CreateTemp(root, ".sandbox-test-*")
	if err != nil {
		return fmt.Errorf("create sandbox settings: %w", err)
	}
	defer os.Remove(file.Name())
	writeErr := json.NewEncoder(file).Encode(value)
	if err := errors.Join(writeErr, file.Close()); err != nil {
		return fmt.Errorf("write sandbox settings: %w", err)
	}
	if err := os.Rename(file.Name(), destination); err != nil {
		return fmt.Errorf("save sandbox settings: %w", err)
	}
	return nil
}
