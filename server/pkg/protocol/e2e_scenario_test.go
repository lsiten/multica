package protocol

import (
	"testing"

	"github.com/stretchr/testify/require"
)

func TestE2EScenarioValidation(t *testing.T) {
	text := "fixture"
	assertion := E2EStep{Kind: "assert_text", Target: "Ready"}
	for _, test := range []struct {
		name  string
		input E2EScenario
		web   bool
		app   bool
	}{
		{"assertion", E2EScenario{Version: 1, Steps: []E2EStep{assertion}}, true, true},
		{"click and assert", E2EScenario{Version: 1, Steps: []E2EStep{{Kind: "click", Target: "Run"}, assertion}}, true, true},
		{"Web field", E2EScenario{Version: 1, Steps: []E2EStep{{Kind: "fill", Target: "Name", Value: &text}, assertion}}, true, false},
		{"native capture requires final verification", E2EScenario{Version: 1, Steps: []E2EStep{assertion, {Kind: "click", Target: "Run"}}}, true, false},
		{"arbitrary action", E2EScenario{Version: 1, Steps: []E2EStep{{Kind: "script", Target: "Run"}, assertion}}, false, false},
		{"unrecognized version", E2EScenario{Version: 2, Steps: []E2EStep{assertion}}, false, false},
	} {
		t.Run(test.name, func(t *testing.T) {
			require.Equal(t, test.web, test.input.Validate() == nil)
			require.Equal(t, test.app, test.input.ValidateNative() == nil)
		})
	}
}
