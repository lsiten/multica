// Package processproxy applies the desktop-managed proxy policy to an opted-in runtime.
package processproxy

import (
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"strings"
)

type policy struct {
	BypassAll bool              `json:"bypassAll"`
	Modes     map[string]string `json:"modes"`
}

var proxyEnvironmentNames = []string{
	"HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
	"http_proxy", "https_proxy", "all_proxy", "no_proxy",
}

// A daemon sets this once, before it creates any clients or starts children.
var runtimePolicy *runtimeConfig

type runtimeConfig struct {
	policy   policy
	original map[string]string
}

// Configure reads the profile policy and applies it to the current daemon.
// It preserves the original proxy environment for children set to follow it.
func Configure(path string) error {
	raw, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("read process proxy policy: %w", err)
	}
	var settings policy
	if err := json.Unmarshal(raw, &settings); err != nil {
		return fmt.Errorf("decode process proxy policy: %w", err)
	}
	for _, mode := range settings.Modes {
		if mode != "system" && mode != "direct" {
			return errors.New("invalid process proxy mode")
		}
	}

	config := &runtimeConfig{policy: settings, original: map[string]string{}}
	for _, key := range proxyEnvironmentNames {
		if value, ok := os.LookupEnv(key); ok {
			config.original[key] = value
		}
	}
	if settings.bypass("daemon") {
		for _, key := range proxyEnvironmentNames {
			if err := os.Unsetenv(key); err != nil {
				return fmt.Errorf("clear proxy environment: %w", err)
			}
		}
		if err := os.Setenv("NO_PROXY", "*"); err != nil {
			return fmt.Errorf("set proxy bypass: %w", err)
		}
	}
	runtimePolicy = config
	return nil
}

func (p policy) bypass(role string) bool {
	return p.BypassAll || p.Modes[role] == "direct"
}

// ChildEnvironment leaves unmanaged launches on their existing environment.
func ChildEnvironment(role string, environment map[string]string) map[string]string {
	if runtimePolicy == nil {
		return environment
	}
	switch role {
	case "ai", "mirror", "application", "environment", "gateway":
		return runtimePolicy.childEnvironment(role, environment)
	default:
		return environment
	}
}

func (c *runtimeConfig) childEnvironment(role string, environment map[string]string) map[string]string {
	env := make(map[string]string, len(environment)+len(c.original))
	maps.Copy(env, environment)
	for key := range env {
		switch strings.ToUpper(key) {
		case "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY":
			delete(env, key)
		}
	}
	if c.policy.bypass(role) {
		env["NO_PROXY"] = "*"
	} else {
		maps.Copy(env, c.original)
	}
	return env
}
