package protocol

type DeviceDependency string

const (
	DeviceDesktop       DeviceDependency = "desktop"
	DeviceMobile        DeviceDependency = "mobile"
	DeviceAndroidTools  DeviceDependency = "android_tools"
	DeviceXcode         DeviceDependency = "xcode"
	DeviceIOSRuntime    DeviceDependency = "ios_runtime"
	DeviceAndroidSDK    DeviceDependency = "android_sdk"
	DeviceAppiumAndroid DeviceDependency = "appium_android"
	DeviceAppiumIOS     DeviceDependency = "appium_ios"
	DeviceAppiumMac     DeviceDependency = "appium_macos"
	DeviceAppiumWindows DeviceDependency = "appium_windows"
)

func (dependency DeviceDependency) Installable() bool {
	switch dependency {
	case DeviceDesktop, DeviceMobile, DeviceAndroidTools, DeviceIOSRuntime, DeviceAppiumAndroid, DeviceAppiumIOS, DeviceAppiumMac, DeviceAppiumWindows:
		return true
	default:
		return false
	}
}

type DeviceDependencyStatus struct {
	Dependency  DeviceDependency `json:"dependency"`
	Status      string           `json:"status"`
	CanInstall  bool             `json:"can_install,omitempty"`
	Permissions bool             `json:"permissions,omitempty"`
}

type DeviceSetupStatus struct {
	Dependency DeviceDependency `json:"dependency"`
	Status     string           `json:"status"`
	Error      string           `json:"error,omitempty"`
}
