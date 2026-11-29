package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/multica-ai/multica/server/internal/agentdesktop"
	"github.com/multica-ai/multica/server/internal/cli"
	"github.com/multica-ai/multica/server/internal/sandboxtest/appium"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

var errDeviceSetupUnsupported = errors.New("this dependency is unavailable on the selected runtime")

func (d *Daemon) deviceDependencies(ctx context.Context) []protocol.DeviceDependencyStatus {
	probeCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	desktop := d.refreshDeviceDesktop(probeCtx)
	desktopInstalled := desktop.Reason != protocol.AgentDesktopReasonMissing &&
		desktop.Reason != protocol.AgentDesktopReasonVersionMismatch && desktop.Reason != protocol.AgentDesktopReasonInvalidInstall
	desktopStatus := dependencyStatus(protocol.DeviceDesktop, desktop.Ready, !desktopInstalled)
	if desktopInstalled && !desktop.Ready {
		desktopStatus.Status = "unavailable"
		desktopStatus.Permissions = runtime.GOOS == "darwin"
	}
	_, mobileErr := d.agentDeviceCommand(probeCtx)
	rows := []protocol.DeviceDependencyStatus{desktopStatus, dependencyStatus(protocol.DeviceMobile, mobileErr == nil, true)}
	adbReady := d.testDeviceADB() != ""
	rows = append(rows, dependencyStatus(protocol.DeviceAndroidTools, adbReady, androidToolsArchive() != ""),
		dependencyStatus(protocol.DeviceAndroidSDK, androidSDKHome() != "", false))
	if runtime.GOOS == "darwin" {
		xcode := xcodeReady(probeCtx)
		rows = append(rows, dependencyStatus(protocol.DeviceXcode, xcode, false),
			dependencyStatus(protocol.DeviceIOSRuntime, xcode && iosRuntimeReady(probeCtx), xcode))
	}
	externalCtx, stop := context.WithTimeout(probeCtx, time.Second)
	external := appium.New().Ready(externalCtx)
	stop()
	for _, target := range deviceAppiumTargets {
		if !target.supported(runtime.GOOS) {
			continue
		}
		entry := dependencyStatus(target.dependency, d.hasManagedAppium(target.platform), true)
		if entry.Status == "missing" && d.appiumInstalled(target) {
			entry.Status = "installed"
		} else if external && entry.Status == "missing" {
			entry.Status = "external"
		}
		rows = append(rows, entry)
	}
	return rows
}

func (d *Daemon) refreshDeviceDesktop(ctx context.Context) protocol.AgentDesktopReadiness {
	var previouslyReady bool
	if d.rootCtx != nil {
		previouslyReady = agentdesktop.CachedReadiness().Ready
	}
	readiness, _ := agentdesktop.RefreshReadiness(ctx)
	if ctx.Err() == nil && d.rootCtx != nil && d.client != nil && readiness.Ready != previouslyReady {
		go d.publishDesktopReadiness(d.rootCtx)
	}
	return readiness
}

func (d *Daemon) publishDesktopReadiness(ctx context.Context) {
	d.mu.Lock()
	workspaces := make([]string, 0, len(d.workspaces))
	for workspace := range d.workspaces {
		workspaces = append(workspaces, workspace)
	}
	d.mu.Unlock()
	for _, workspace := range workspaces {
		if ctx.Err() != nil {
			return
		}
		operationCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
		err := d.withWorkspaceRegisterLock(workspace, func() error {
			return d.applyProfileDriftRegistration(operationCtx, workspace)
		})
		cancel()
		if err != nil && ctx.Err() == nil {
			d.logger.Debug("desktop readiness could not be published", "error", err)
		}
	}
}

func dependencyStatus(dependency protocol.DeviceDependency, ready, canInstall bool) protocol.DeviceDependencyStatus {
	result := protocol.DeviceDependencyStatus{Dependency: dependency, Status: "missing", CanInstall: canInstall}
	if ready {
		result.Status, result.CanInstall = "ready", false
	}
	return result
}

func xcodeReady(ctx context.Context) bool {
	_, err := probeTestDevices(ctx, "/usr/bin/xcrun", "--find", "simctl")
	return err == nil
}

func iosRuntimeReady(ctx context.Context) bool {
	var runtimes struct {
		Runtimes []struct {
			Identifier  string `json:"identifier"`
			IsAvailable bool   `json:"isAvailable"`
		} `json:"runtimes"`
	}
	data, err := probeTestDevices(ctx, "/usr/bin/xcrun", "simctl", "list", "runtimes", "-j")
	if err != nil || json.Unmarshal(data, &runtimes) != nil {
		return false
	}
	for _, item := range runtimes.Runtimes {
		if item.IsAvailable && strings.HasPrefix(item.Identifier, "com.apple.CoreSimulator.SimRuntime.iOS-") {
			return true
		}
	}
	return false
}

func (d *Daemon) deviceSetupStatus() *protocol.DeviceSetupStatus {
	d.deviceSetupMu.Lock()
	defer d.deviceSetupMu.Unlock()
	if d.deviceSetup != nil {
		result := *d.deviceSetup
		return &result
	}
	root, err := cli.ProfileDir(d.cfg.Profile)
	if err != nil {
		return nil
	}
	raw, err := os.ReadFile(filepath.Join(root, "device-setup.json"))
	if err != nil {
		return nil
	}
	var status protocol.DeviceSetupStatus
	if json.Unmarshal(raw, &status) != nil || !status.Dependency.Installable() {
		return nil
	}
	if status.Status == "running" {
		status.Status = "interrupted"
	}
	return &status
}

func (d *Daemon) queueDeviceSetup(dependency protocol.DeviceDependency) error {
	if d.rootCtx == nil || d.rootCtx.Err() != nil {
		return errSandboxDaemonStopped
	}
	d.deviceSetupMu.Lock()
	defer d.deviceSetupMu.Unlock()
	if d.deviceSetup != nil {
		if d.deviceSetup.Dependency == dependency {
			return nil
		}
		return errors.New("another device dependency installation is running")
	}
	root, err := cli.ProfileDir(d.cfg.Profile)
	if err != nil {
		return err
	}
	path := filepath.Join(root, "device-setup.json")
	status := protocol.DeviceSetupStatus{Dependency: dependency, Status: "running"}
	if err := writeSandboxTestState(path, status); err != nil {
		return err
	}
	d.deviceSetup = &status
	go d.runDeviceSetup(d.rootCtx, path, dependency)
	return nil
}

func (d *Daemon) runDeviceSetup(ctx context.Context, path string, dependency protocol.DeviceDependency) {
	budget := 12 * time.Minute
	if dependency == protocol.DeviceIOSRuntime {
		budget = 60 * time.Minute
	}
	ctx, cancel := context.WithTimeout(ctx, budget)
	defer cancel()
	err := d.installDeviceDependency(ctx, dependency)
	result := protocol.DeviceSetupStatus{Dependency: dependency, Status: "completed"}
	if err != nil {
		result.Status, result.Error = "failed", err.Error()
	}
	d.deviceSetupMu.Lock()
	defer d.deviceSetupMu.Unlock()
	if err := writeSandboxTestState(path, result); err != nil {
		d.logger.Warn("could not save device setup result", "error", err)
	}
	d.deviceSetup = nil
}

func (d *Daemon) installDeviceDependency(ctx context.Context, dependency protocol.DeviceDependency) error {
	switch dependency {
	case protocol.DeviceDesktop:
		if _, err := agentdesktop.Install(ctx, agentdesktop.InstallOptions{}, io.Discard); err != nil {
			return err
		}
		d.refreshDeviceDesktop(ctx)
		return nil
	case protocol.DeviceMobile:
		if _, err := d.agentDeviceCommand(ctx); err == nil {
			return nil
		}
		return d.installDevicePackages(ctx, agentDevicePackage, []string{agentDevicePackage})
	case protocol.DeviceIOSRuntime:
		if runtime.GOOS != "darwin" || !xcodeReady(ctx) {
			return errors.New("install and initialize Xcode on the selected Mac first")
		}
		if iosRuntimeReady(ctx) {
			return nil
		}
		if err := runSandboxEngineSetup(ctx, "/usr/bin/xcodebuild", "-downloadPlatform", "iOS"); err != nil {
			return err
		}
		if !iosRuntimeReady(ctx) {
			return errors.New("Xcode did not report an installed iOS simulator runtime")
		}
		return nil
	case protocol.DeviceAndroidTools:
		if d.testDeviceADB() != "" {
			return nil
		}
		return d.installAndroidTools(ctx)
	default:
		for _, target := range deviceAppiumTargets {
			if target.dependency == dependency && target.supported(runtime.GOOS) {
				if !d.appiumInstalled(target) {
					if err := d.installDevicePackages(ctx, target.packageSpec, []string{appiumPackage, target.packageSpec}); err != nil {
						return err
					}
				}
				driver, err := d.ensureManagedAppium(ctx, target)
				if err != nil {
					return err
				}
				if !driver.Ready(ctx) {
					return appium.ErrDriverUnavailable
				}
				return nil
			}
		}
		return errDeviceSetupUnsupported
	}
}
