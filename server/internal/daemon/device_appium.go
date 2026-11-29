package daemon

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"time"

	"github.com/multica-ai/multica/server/internal/sandboxtest/appium"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

const appiumPackage = "appium@3.2.0"

type deviceAppiumTarget struct {
	dependency  protocol.DeviceDependency
	platform    string
	host        string
	packageSpec string
}

var deviceAppiumTargets = [...]deviceAppiumTarget{
	{protocol.DeviceAppiumAndroid, "android", "", "appium-uiautomator2-driver@8.7.3"},
	{protocol.DeviceAppiumIOS, "ios", "darwin", "appium-xcuitest-driver@12.22.8"},
	{protocol.DeviceAppiumMac, "macos", "darwin", "appium-mac2-driver@4.6.1"},
	{protocol.DeviceAppiumWindows, "windows", "windows", "appium-wincore-driver@3.3.2"},
}

func (target deviceAppiumTarget) supported(host string) bool {
	if target.host != "" {
		return target.host == host
	}
	return host == "darwin" || host == "linux" || host == "windows"
}

type managedAppium struct {
	driver appium.Driver
	done   <-chan error
}

func (d *Daemon) appiumEntry(target deviceAppiumTarget) (string, string) {
	root, err := d.deviceToolsDirectory()
	if err != nil {
		return "", ""
	}
	project := filepath.Join(root, target.packageSpec)
	return project, filepath.Join(project, "node_modules", "appium", "index.js")
}

func (d *Daemon) appiumInstalled(target deviceAppiumTarget) bool {
	_, script := d.appiumEntry(target)
	if script == "" {
		return false
	}
	_, err := os.Stat(script)
	return err == nil
}

func (d *Daemon) hasManagedAppium(platform string) bool {
	if !d.appiumMu.TryLock() {
		return false
	}
	defer d.appiumMu.Unlock()
	service, exists := d.appiumServices[platform]
	if !exists {
		return false
	}
	select {
	case <-service.done:
		return false
	default:
		return true
	}
}

func (d *Daemon) deviceAppium(ctx context.Context, platform string) appium.Driver {
	for _, target := range deviceAppiumTargets {
		if target.platform != platform || !target.supported(runtime.GOOS) || !d.appiumInstalled(target) {
			continue
		}
		if driver, err := d.ensureManagedAppium(ctx, target); err == nil {
			return driver
		}
		break
	}
	return appium.New()
}

func (d *Daemon) startConfiguredAppium(ctx context.Context) {
	for _, target := range deviceAppiumTargets {
		if target.supported(runtime.GOOS) && d.appiumInstalled(target) {
			probeCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
			_, err := d.ensureManagedAppium(probeCtx, target)
			cancel()
			if err != nil && ctx.Err() == nil {
				d.logger.Debug("managed Appium startup failed", "platform", target.platform, "error", err)
			}
		}
	}
}

func (d *Daemon) ensureManagedAppium(ctx context.Context, target deviceAppiumTarget) (appium.Driver, error) {
	if d.rootCtx == nil || d.rootCtx.Err() != nil {
		return appium.Driver{}, errSandboxDaemonStopped
	}
	d.appiumMu.Lock()
	defer d.appiumMu.Unlock()
	if service, exists := d.appiumServices[target.platform]; exists {
		select {
		case <-service.done:
			delete(d.appiumServices, target.platform)
		default:
			return service.driver, nil
		}
	}
	return d.startManagedAppium(ctx, target)
}

func (d *Daemon) startManagedAppium(ctx context.Context, target deviceAppiumTarget) (appium.Driver, error) {
	node := d.findDeviceNode(ctx, false)
	if node == "" {
		return appium.Driver{}, errors.New("Node.js for the managed Appium service is unavailable")
	}
	bind, err := (&net.ListenConfig{}).Listen(ctx, "tcp4", "127.0.0.1:0")
	if err != nil {
		return appium.Driver{}, err
	}
	port := bind.Addr().(*net.TCPAddr).Port
	if err := bind.Close(); err != nil {
		return appium.Driver{}, err
	}
	project, script := d.appiumEntry(target)
	args := []string{script, "--address", "127.0.0.1", "--port", strconv.Itoa(port), "--log-level", "error"}
	command := exec.CommandContext(d.rootCtx, node, args...)
	command.Dir = project
	command.Env = d.appiumEnvironment(node)
	command.Stdout, command.Stderr = io.Discard, io.Discard
	command.WaitDelay = time.Second
	if err := command.Start(); err != nil {
		return appium.Driver{}, fmt.Errorf("start managed Appium for %s: %w", target.platform, err)
	}
	done := make(chan error, 1)
	go func() {
		done <- command.Wait()
		close(done)
	}()
	driver := appium.NewOnLoopbackPort(port)
	if err := waitForManagedAppium(ctx, driver, done); err != nil {
		if killErr := command.Process.Kill(); killErr != nil && !errors.Is(killErr, os.ErrProcessDone) {
			return appium.Driver{}, errors.Join(err, killErr)
		}
		return appium.Driver{}, err
	}
	if d.appiumServices == nil {
		d.appiumServices = make(map[string]managedAppium)
	}
	d.appiumServices[target.platform] = managedAppium{driver: driver, done: done}
	return driver, nil
}

func waitForManagedAppium(ctx context.Context, driver appium.Driver, done <-chan error) error {
	ctx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	ticker := time.NewTicker(250 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case err := <-done:
			if err == nil {
				return errors.New("managed Appium stopped before becoming ready")
			}
			return fmt.Errorf("managed Appium stopped before becoming ready: %w", err)
		case <-ctx.Done():
			return fmt.Errorf("managed Appium did not become ready: %w", ctx.Err())
		case <-ticker.C:
			probe, stop := context.WithTimeout(ctx, time.Second)
			ready := driver.Ready(probe)
			stop()
			if ready {
				return nil
			}
		}
	}
}

func (d *Daemon) appiumEnvironment(node string) []string {
	env := deviceToolEnvironment(filepath.Dir(node))
	if sdk := androidSDKHome(); sdk != "" {
		env = append(env, "ANDROID_HOME="+sdk, "ANDROID_SDK_ROOT="+sdk)
	}
	return env
}

func androidSDKHome() string {
	for _, name := range []string{"ANDROID_HOME", "ANDROID_SDK_ROOT"} {
		if root := os.Getenv(name); filepath.IsAbs(root) {
			if info, err := os.Stat(filepath.Join(root, "platform-tools")); err == nil && info.IsDir() {
				return root
			}
		}
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	paths := []string{filepath.Join(home, "Android", "Sdk"), filepath.Join(home, "Library", "Android", "sdk")}
	if local := os.Getenv("LOCALAPPDATA"); filepath.IsAbs(local) {
		paths = append(paths, filepath.Join(local, "Android", "Sdk"))
	}
	for _, root := range paths {
		if info, err := os.Stat(filepath.Join(root, "platform-tools")); err == nil && info.IsDir() {
			return root
		}
	}
	return ""
}
