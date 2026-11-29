package daemon

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/multica-ai/multica/server/pkg/protocol"
)

func (d *Daemon) discoverTestDevices(ctx context.Context) protocol.TestDeviceDiscovery {
	result := protocol.TestDeviceDiscovery{Devices: []protocol.TestDeviceObservation{}, Backends: []protocol.TestDeviceBackend{}}
	platform := normalizeGOOS(runtime.GOOS)
	if platform == "macos" || platform == "windows" {
		name := strings.TrimSpace(d.cfg.DeviceName)
		if name == "" {
			name = platform
		}
		result.Backends = append(result.Backends, protocol.TestDeviceDesktop)
		result.Devices = append(result.Devices, testDeviceObservation(protocol.TestDeviceDesktop, "host", name, testDeviceAttributes{
			platform: platform, kind: "desktop", presence: protocol.TestDeviceOnline,
		}))
	}
	if adb := d.testDeviceADB(); adb != "" {
		if output, err := probeTestDevices(ctx, adb, "devices", "-l"); err == nil {
			if devices, valid := parseAndroidTestDevices(string(output)); valid {
				result.Backends = append(result.Backends, protocol.TestDeviceAndroid)
				result.Devices = append(result.Devices, devices...)
			}
		}
	}
	if platform == "macos" {
		discoverAppleTestDevices(ctx, &result)
	}
	ready := make(map[string]bool)
	for index := range result.Devices {
		device := &result.Devices[index]
		if value, checked := ready[device.Platform]; checked {
			device.DriverReady = value
			continue
		}
		probeCtx, cancel := context.WithTimeout(ctx, 4*time.Second)
		device.DriverReady = d.deviceAppium(probeCtx, device.Platform).Ready(probeCtx)
		cancel()
		ready[device.Platform] = device.DriverReady
	}
	return result
}

func findTestDeviceADB() string {
	if path, err := exec.LookPath("adb"); err == nil {
		return path
	}
	if root := androidSDKHome(); root != "" {
		if path, err := exec.LookPath(filepath.Join(root, "platform-tools", "adb")); err == nil {
			return path
		}
	}
	return ""
}

func parseAndroidTestDevices(output string) ([]protocol.TestDeviceObservation, bool) {
	const header = "List of devices attached"
	devices := []protocol.TestDeviceObservation{}
	started := false
	for line := range strings.Lines(output) {
		line = strings.TrimSpace(line)
		if line == header {
			started = true
			continue
		}
		fields := strings.Fields(line)
		if !started || len(fields) < 2 {
			continue
		}
		id := fields[0]
		var presence protocol.TestDevicePresence
		switch fields[1] {
		case "device":
			presence = protocol.TestDeviceOnline
		case "unauthorized", "no":
			presence = protocol.TestDeviceUnauthorized
		case "offline":
			presence = protocol.TestDeviceOffline
		default:
			continue
		}
		kind, name := "physical", "Android device"
		if strings.HasPrefix(id, "emulator-") {
			kind, name = "simulator", "Android emulator"
		}
		for _, field := range fields[2:] {
			if model, ok := strings.CutPrefix(field, "model:"); ok && model != "" {
				name = strings.ReplaceAll(model, "_", " ")
				if strings.Contains(strings.ToLower(model), "redroid") {
					kind = "simulator"
				}
				break
			}
		}
		devices = append(devices, testDeviceObservation(protocol.TestDeviceAndroid, id, name, testDeviceAttributes{
			platform: "android", kind: kind, presence: presence,
		}))
	}
	return devices, started
}

type testDeviceAttributes struct {
	platform string
	kind     string
	presence protocol.TestDevicePresence
}

func testDeviceObservation(backend protocol.TestDeviceBackend, identity, name string, attributes testDeviceAttributes) protocol.TestDeviceObservation {
	fingerprint := sha256.Sum256([]byte(string(backend) + "\x00" + identity))
	if len(name) > 180 {
		name = strings.ToValidUTF8(name[:177], "") + "…"
	}
	return protocol.TestDeviceObservation{
		Fingerprint: hex.EncodeToString(fingerprint[:]), Backend: backend, Name: name,
		Platform: attributes.platform, Kind: attributes.kind, Presence: attributes.presence, NativeID: identity,
	}
}

func probeTestDevices(ctx context.Context, executable string, args ...string) ([]byte, error) {
	probeCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	return exec.CommandContext(probeCtx, executable, args...).Output()
}
