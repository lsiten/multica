package protocol

import (
	"errors"
	"strings"
	"time"
)

type SandboxTestSettings struct {
	Endpoint       string   `json:"endpoint"`
	APIKey         *string  `json:"api_key,omitempty"`
	Image          string   `json:"image"`
	UseServerProxy bool     `json:"use_server_proxy"`
	Disabled       bool     `json:"disabled"`
	E2EDisabled    bool     `json:"e2e_disabled"`
	WebOrigins     []string `json:"web_origins,omitempty"`
}

func (s SandboxTestSettings) Validate() error {
	if len(s.Endpoint) > 2048 || len(s.Image) > 512 || (s.APIKey != nil && len(*s.APIKey) > 4096) {
		return errors.New("sandbox configuration exceeds its supported size")
	}
	if (s.Endpoint == "") != (s.Image == "") || (s.Endpoint == "" && s.APIKey != nil && *s.APIKey != "") {
		return errors.New("a sandbox URL and runner image must be configured together")
	}
	if len(s.WebOrigins) > 64 {
		return errors.New("too many approved test origins")
	}
	for _, origin := range s.WebOrigins {
		if len(origin) > 512 {
			return errors.New("test origin exceeds its supported size")
		}
	}
	return nil
}

type SandboxTestEnvironment struct {
	OS                 string                   `json:"os"`
	Architecture       string                   `json:"architecture"`
	Docker             string                   `json:"docker"`
	DockerVersion      string                   `json:"docker_version,omitempty"`
	DockerMemory       int64                    `json:"docker_memory_bytes,omitempty"`
	OpenSandbox        string                   `json:"open_sandbox"`
	E2E                string                   `json:"e2e"`
	E2EImage           string                   `json:"e2e_image,omitempty"`
	Endpoint           string                   `json:"endpoint,omitempty"`
	HasAPIKey          bool                     `json:"has_api_key"`
	UseServerProxy     bool                     `json:"use_server_proxy"`
	Disabled           bool                     `json:"disabled"`
	E2EDisabled        bool                     `json:"e2e_disabled"`
	Managed            bool                     `json:"managed"`
	Install            string                   `json:"install,omitempty"`
	InstallError       string                   `json:"install_error,omitempty"`
	CheckedAt          *time.Time               `json:"checked_at,omitempty"`
	WebOrigins         []string                 `json:"web_origins"`
	DeviceDependencies []DeviceDependencyStatus `json:"device_dependencies,omitempty"`
	DeviceSetup        *DeviceSetupStatus       `json:"device_setup,omitempty"`
}

type SandboxWebTestRequest struct {
	TargetURL    string       `json:"target_url"`
	ExpectedText string       `json:"expected_text,omitempty"`
	Scenario     *E2EScenario `json:"scenario,omitempty"`
}

type SandboxExecutionRequest struct {
	Argv    []string `json:"argv"`
	Desktop bool     `json:"desktop,omitempty"`
}

func (c *EnvironmentCommand) ProducesSandboxPreview() bool {
	return c != nil && (c.Action == "sandbox_web_test" ||
		(c.Action == "sandbox_execute" && c.Execution != nil && c.Execution.Desktop))
}

func (r SandboxExecutionRequest) Validate() error {
	if len(r.Argv) == 0 || len(r.Argv) > 64 || r.Argv[0] == "" {
		return errors.New("a bounded command argument list is required")
	}
	for _, argument := range r.Argv {
		if len(argument) > 4096 || strings.ContainsRune(argument, 0) {
			return errors.New("unsupported sandbox command argument")
		}
	}
	return nil
}

type SandboxDeviceTestRequest struct {
	WorkspaceID   string   `json:"workspace_id"`
	DeviceID      string   `json:"device_id"`
	LeaseID       string   `json:"lease_id"`
	BridgeToken   string   `json:"bridge_token"`
	Capture       bool     `json:"capture,omitempty"`
	ScenarioKinds []string `json:"scenario_kinds,omitempty"`
}

func (r SandboxDeviceTestRequest) Validate() error {
	if len(r.WorkspaceID) != 36 || len(r.DeviceID) != 36 || len(r.LeaseID) != 36 || len(r.BridgeToken) != 64 || strings.Trim(r.BridgeToken, "0123456789abcdef") != "" {
		return errors.New("invalid native E2E reservation")
	}
	if len(r.ScenarioKinds) > 0 {
		if len(r.ScenarioKinds) < 2 || len(r.ScenarioKinds) > 9 || r.ScenarioKinds[0] != "launch" ||
			r.ScenarioKinds[len(r.ScenarioKinds)-1] != "assert_text" {
			return errors.New("invalid native scenario steps")
		}
		for _, kind := range r.ScenarioKinds[1:] {
			if kind != "click" && kind != "assert_text" {
				return errors.New("invalid native scenario step")
			}
		}
	}
	return nil
}

func (r SandboxWebTestRequest) Validate() error {
	if len(r.TargetURL) == 0 || len(r.TargetURL) > 8192 {
		return errors.New("a supported test URL is required")
	}
	if r.Scenario != nil {
		if r.ExpectedText != "" {
			return errors.New("use either expected text or a Web test scenario")
		}
		return r.Scenario.Validate()
	}
	if strings.TrimSpace(r.ExpectedText) == "" || len(r.ExpectedText) > 4096 || strings.ContainsRune(r.ExpectedText, 0) {
		return errors.New("a supported URL and expected page text are required")
	}
	return nil
}
