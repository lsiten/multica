package protocol

import "time"

const MaxE2EPreviewFrameBytes = 512 << 10

type E2EPreviewDemand struct {
	Watching bool `json:"watching"`
}

type E2EPreviewFrame struct {
	ClaimToken string         `json:"claim_token,omitempty"`
	PNG        []byte         `json:"png"`
	CapturedAt time.Time      `json:"captured_at"`
	Step       *E2EActiveStep `json:"step,omitempty"`
}

type E2EActiveStep struct {
	Index int    `json:"index"`
	Total int    `json:"total"`
	Kind  string `json:"kind"`
}

func (s E2EActiveStep) MatchesWebScenario(scenario *E2EScenario) bool {
	if scenario == nil || s.Total != len(scenario.Steps)+1 || s.Index < 1 || s.Index > s.Total {
		return false
	}
	if s.Index == 1 {
		return s.Kind == "open"
	}
	return s.Kind == scenario.Steps[s.Index-2].Kind
}

func (s E2EActiveStep) MatchesSteps(kinds []string) bool {
	return s.Index >= 1 && s.Index <= s.Total && s.Total == len(kinds) && s.Kind == kinds[s.Index-1]
}
