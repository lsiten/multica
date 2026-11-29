package protocol

import (
	"errors"
	"time"
)

const (
	EventTestDeviceActionQuery    = "test-device:action-query"
	EventTestDeviceActionResult   = "test-device:action-result"
	EventTestDeviceActionProgress = "test-device:action-progress"
	TestDeviceActionTimeout       = 28 * time.Second
	TestDeviceWaitTimeout         = 90 * time.Second
	TestDeviceWaitWindow          = 25 * time.Second
	TestDeviceToolTimeout         = 150 * time.Minute
	TestDeviceWaitHeader          = "X-Multica-Device-Wait"
	TestDevicePending             = "waiting_for_device"
	TestDeviceRunTimeout          = 74 * time.Second
	TestDeviceClientTimeout       = TestDeviceWaitTimeout + TestDeviceRunTimeout + 10*time.Second
	MaxTestDeviceScreenshotBytes  = 220 * 1024
	MaxTestDeviceControls         = 128
)

type TestDeviceAction struct {
	Fingerprint  string            `json:"fingerprint"`
	Backend      TestDeviceBackend `json:"backend"`
	Platform     string            `json:"platform"`
	Application  string            `json:"application"`
	ExpectedText string            `json:"expected_text"`
	TapText      string            `json:"tap_text,omitempty"`
	Capture      bool              `json:"capture,omitempty"`
	Mobile       bool              `json:"mobile,omitempty"`
	Scenario     *E2EScenario      `json:"scenario,omitempty"`
}

func (a TestDeviceAction) Validate() error {
	if !ValidEnvironmentIdentity(a.Fingerprint) || len(a.Application) == 0 || len(a.Application) > 260 {
		return errors.New("invalid device action")
	}
	return a.ValidateTest()
}

func (a TestDeviceAction) ValidateTest() error {
	if a.Mobile {
		if (a.Platform != "ios" && a.Platform != "android") || a.Scenario != nil || a.ExpectedText != "" || len(a.TapText) > 512 {
			return errors.New("invalid mobile inspection")
		}
		return nil
	}
	if a.Scenario != nil {
		if a.ExpectedText != "" || a.TapText != "" {
			return errors.New("use either native test text or a native scenario")
		}
		return a.Scenario.ValidateNative()
	}
	if len(a.ExpectedText) == 0 || len(a.ExpectedText) > 512 || len(a.TapText) > 512 {
		return errors.New("invalid device test text")
	}
	return nil
}

func (a TestDeviceAction) MobileSteps() []string {
	if a.TapText != "" {
		return []string{"launch", "inspect", "click"}
	}
	return []string{"launch", "inspect"}
}

func (a TestDeviceAction) Interacts() bool {
	return a.TapText != "" || (a.Scenario != nil && a.Scenario.Interacts())
}

func (a TestDeviceAction) Timeout() time.Duration {
	if a.Scenario != nil || a.Mobile {
		return 48 * time.Second
	}
	return TestDeviceActionTimeout
}

type TestDeviceActionQuery struct {
	RuntimeEnvelope
	Action TestDeviceAction `json:"action"`
}

type TestDeviceActionProgress struct {
	RuntimeEnvelope
	Step       E2EActiveStep `json:"step"`
	Screenshot []byte        `json:"screenshot,omitempty"`
}

type TestDeviceControl struct {
	Kind  string `json:"kind"`
	Label string `json:"label"`
}

type TestDeviceActionResult struct {
	RuntimeEnvelope
	Found      bool                `json:"found"`
	Screenshot []byte              `json:"screenshot,omitempty"`
	Error      string              `json:"error,omitempty"`
	Controls   []TestDeviceControl `json:"controls,omitempty"`
	Steps      []E2EStepResult     `json:"steps,omitempty"`
}
