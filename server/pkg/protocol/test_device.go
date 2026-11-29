package protocol

import (
	"errors"
	"slices"
	"strings"
)

type TestDevicePresence string

const (
	TestDeviceOnline       TestDevicePresence = "online"
	TestDeviceOffline      TestDevicePresence = "offline"
	TestDeviceUnauthorized TestDevicePresence = "unauthorized"
	TestDeviceOnDemand     TestDevicePresence = "on_demand"
)

type TestDeviceBackend string

const (
	TestDeviceDesktop   TestDeviceBackend = "host_desktop"
	TestDeviceAndroid   TestDeviceBackend = "android_adb"
	TestDeviceApple     TestDeviceBackend = "apple_device"
	TestDeviceSimulator TestDeviceBackend = "apple_simulator"
	TestDeviceVirtual   TestDeviceBackend = "managed_virtual"
)

type TestDeviceObservation struct {
	Fingerprint string             `json:"fingerprint"`
	Backend     TestDeviceBackend  `json:"backend"`
	Platform    string             `json:"platform"`
	Kind        string             `json:"kind"`
	Name        string             `json:"name"`
	Presence    TestDevicePresence `json:"presence"`
	NativeID    string             `json:"-"`
	DriverReady bool               `json:"driver_ready"`
}

type TestDeviceDiscovery struct {
	Devices  []TestDeviceObservation `json:"devices"`
	Backends []TestDeviceBackend     `json:"backends"`
}

func (d TestDeviceDiscovery) Validate() error {
	invalid := errors.New("invalid runtime device discovery result")
	if len(d.Devices) > 256 || len(d.Backends) > 5 {
		return invalid
	}
	backends := map[TestDeviceBackend]bool{}
	for _, backend := range d.Backends {
		if backends[backend] || !slices.Contains([]TestDeviceBackend{TestDeviceDesktop, TestDeviceAndroid, TestDeviceApple, TestDeviceSimulator, TestDeviceVirtual}, backend) {
			return invalid
		}
		backends[backend] = true
	}
	fingerprints := map[string]bool{}
	for _, device := range d.Devices {
		if !ValidEnvironmentIdentity(device.Fingerprint) || fingerprints[device.Fingerprint] ||
			!backends[device.Backend] || strings.TrimSpace(device.Name) == "" || len(device.Name) > 180 ||
			!slices.Contains([]string{"windows", "macos", "android", "ios", "linux"}, device.Platform) ||
			!slices.Contains([]string{"desktop", "physical", "simulator", "virtual_machine"}, device.Kind) ||
			!slices.Contains([]TestDevicePresence{TestDeviceOnline, TestDeviceOffline, TestDeviceUnauthorized, TestDeviceOnDemand}, device.Presence) {
			return invalid
		}
		fingerprints[device.Fingerprint] = true
	}
	return nil
}
