package capture

import (
	"errors"
	"math"
	"testing"
)

func validWindowConfig() Config {
	return Config{
		DisplayID: 7, WindowID: 42, WindowProcessID: 900,
		WindowWidth: 800, WindowHeight: 600, WindowScale: 2,
		Width: 1600, Height: 1200, FPS: 30, Bitrate: 4_000_000,
	}
}

func TestWindowConfigRequiresExactAuthorizedIdentity(t *testing.T) {
	if err := validWindowConfig().validate(); err != nil {
		t.Fatalf("valid independent-window config rejected: %v", err)
	}
	tests := map[string]func(*Config){
		"missing process":    func(c *Config) { c.WindowProcessID = 0 },
		"missing window":     func(c *Config) { c.WindowID = 0 },
		"orphan process":     func(c *Config) { c.WindowID = 0; c.WindowProcessID = 900 },
		"missing geometry":   func(c *Config) { c.WindowWidth = 0 },
		"tiny geometry":      func(c *Config) { c.WindowHeight = 63 },
		"invalid scale":      func(c *Config) { c.WindowScale = math.NaN() },
		"excluded target":    func(c *Config) { c.ExcludedWindowIDs = []uint32{c.WindowID} },
		"zero excluded ID":   func(c *Config) { c.ExcludedWindowIDs = []uint32{0} },
		"missing display ID": func(c *Config) { c.DisplayID = 0 },
	}
	for name, mutate := range tests {
		t.Run(name, func(t *testing.T) {
			config := validWindowConfig()
			mutate(&config)
			if err := config.validate(); !errors.Is(err, ErrConfig) {
				t.Fatalf("invalid config accepted: %+v err=%v", config, err)
			}
		})
	}
}
