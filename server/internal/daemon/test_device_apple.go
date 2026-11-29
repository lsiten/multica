package daemon

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	"github.com/multica-ai/multica/server/pkg/protocol"
)

type appleSimulatorList struct {
	Devices map[string][]struct {
		UDID        string `json:"udid"`
		Name        string `json:"name"`
		State       string `json:"state"`
		IsAvailable bool   `json:"isAvailable"`
	} `json:"devices"`
}

type applePhysicalDeviceList struct {
	Result struct {
		Devices []struct {
			Identifier         string `json:"identifier"`
			HardwareProperties struct {
				UDID     string `json:"udid"`
				Platform string `json:"platform"`
			} `json:"hardwareProperties"`
			DeviceProperties struct {
				Name                string `json:"name"`
				DeveloperModeStatus string `json:"developerModeStatus"`
			} `json:"deviceProperties"`
			ConnectionProperties struct {
				PairingState string `json:"pairingState"`
				TunnelState  string `json:"tunnelState"`
			} `json:"connectionProperties"`
		} `json:"devices"`
	} `json:"result"`
}

func discoverAppleTestDevices(ctx context.Context, result *protocol.TestDeviceDiscovery) {
	xcrun, err := exec.LookPath("xcrun")
	if err != nil {
		return
	}
	if output, err := probeTestDevices(ctx, xcrun, "simctl", "list", "devices", "available", "--json"); err == nil {
		var simulators appleSimulatorList
		if json.Unmarshal(output, &simulators) == nil && simulators.Devices != nil {
			result.Backends = append(result.Backends, protocol.TestDeviceSimulator)
			for version, devices := range simulators.Devices {
				if !strings.Contains(version, ".iOS-") {
					continue
				}
				for _, device := range devices {
					if !device.IsAvailable || device.UDID == "" || device.Name == "" {
						continue
					}
					presence := protocol.TestDeviceOnDemand
					if device.State == "Booted" {
						presence = protocol.TestDeviceOnline
					}
					result.Devices = append(result.Devices, testDeviceObservation(protocol.TestDeviceSimulator, device.UDID, device.Name, testDeviceAttributes{
						platform: "ios", kind: "simulator", presence: presence,
					}))
				}
			}
		}
	}
	discoverApplePhysicalTestDevices(ctx, xcrun, result)
}

func discoverApplePhysicalTestDevices(ctx context.Context, xcrun string, result *protocol.TestDeviceDiscovery) {
	root, err := os.MkdirTemp("", "multica-device-discovery-*")
	if err != nil {
		return
	}
	path := filepath.Join(root, "devices.json")
	defer os.Remove(root)
	defer os.Remove(path)
	if _, err := probeTestDevices(ctx, xcrun, "devicectl", "list", "devices", "--json-output", path); err != nil {
		return
	}
	data, err := os.ReadFile(path)
	if err != nil || len(data) > 2<<20 {
		return
	}
	var inventory applePhysicalDeviceList
	if json.Unmarshal(data, &inventory) != nil || inventory.Result.Devices == nil {
		return
	}
	result.Backends = append(result.Backends, protocol.TestDeviceApple)
	for _, device := range inventory.Result.Devices {
		if device.HardwareProperties.Platform != "iOS" {
			continue
		}
		id := device.HardwareProperties.UDID
		if id == "" {
			id = device.Identifier
		}
		if id == "" || device.DeviceProperties.Name == "" {
			continue
		}
		presence := protocol.TestDeviceOffline
		switch {
		case device.ConnectionProperties.PairingState != "paired", device.DeviceProperties.DeveloperModeStatus == "disabled":
			presence = protocol.TestDeviceUnauthorized
		case device.ConnectionProperties.TunnelState == "connected", device.ConnectionProperties.TunnelState == "available":
			presence = protocol.TestDeviceOnline
		}
		result.Devices = append(result.Devices, testDeviceObservation(protocol.TestDeviceApple, id, device.DeviceProperties.Name, testDeviceAttributes{
			platform: "ios", kind: "physical", presence: presence,
		}))
	}
}
