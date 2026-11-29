package protocol

import (
	"errors"
	"fmt"
	"strings"
	"time"
)

const (
	MaxParallelE2ECases      = 2
	MaxE2EScenarioBytes      = 32 << 10
	WebScenarioRuntimeBudget = 38 * time.Second
	WebScenarioRequestBudget = 52 * time.Second
	WebScenarioClientBudget  = 62 * time.Second
)

type E2EScenario struct {
	Version int       `json:"version"`
	Steps   []E2EStep `json:"steps"`
}

type E2EStep struct {
	Kind   string  `json:"kind"`
	Target string  `json:"target"`
	Value  *string `json:"value,omitempty"`
}

type E2EStepResult struct {
	Kind       string `json:"kind"`
	Status     string `json:"status"`
	DurationMS int    `json:"duration_ms"`
	Target     string `json:"target,omitempty"`
}

func (s E2EScenario) Validate() error {
	if s.Version != 1 || len(s.Steps) < 1 || len(s.Steps) > 8 {
		return errors.New("test scenario version 1 requires one to eight steps")
	}
	hasAssertion := false
	for i, step := range s.Steps {
		if err := step.validate(); err != nil {
			return fmt.Errorf("scenario step %d: %w", i+1, err)
		}
		hasAssertion = hasAssertion || step.Kind == "assert_text"
	}
	if !hasAssertion {
		return errors.New("a test scenario requires a visible text assertion")
	}
	return nil
}

func (s E2EStep) validate() error {
	if strings.TrimSpace(s.Target) == "" || len(s.Target) > 512 || strings.ContainsRune(s.Target, 0) {
		return errors.New("a supported locator is required")
	}
	switch s.Kind {
	case "click", "assert_text":
		if s.Value != nil {
			return errors.New("only fill accepts a value")
		}
	case "fill":
		if s.Value == nil || len(*s.Value) > 2048 || strings.ContainsRune(*s.Value, 0) {
			return errors.New("fill requires a supported text value")
		}
	default:
		return errors.New("unsupported test step")
	}
	return nil
}

func (s E2EScenario) ValidateNative() error {
	if err := s.Validate(); err != nil {
		return err
	}
	for _, step := range s.Steps {
		if step.Kind == "fill" {
			return errors.New("native scenario version 1 supports click and assert_text")
		}
	}
	if s.Steps[len(s.Steps)-1].Kind != "assert_text" {
		return errors.New("a native scenario must finish with a visible text assertion")
	}
	return nil
}

func (s E2EScenario) Kinds(first string) []string {
	kinds := make([]string, 1, len(s.Steps)+1)
	kinds[0] = first
	for _, step := range s.Steps {
		kinds = append(kinds, step.Kind)
	}
	return kinds
}

func (s E2EScenario) Interacts() bool {
	for _, step := range s.Steps {
		if step.Kind == "click" || step.Kind == "fill" {
			return true
		}
	}
	return false
}

func ValidE2EStepResults(steps []E2EStepResult, expected []string, passed bool) bool {
	if len(steps) != len(expected) {
		return false
	}
	failed := false
	for i, step := range steps {
		if step.Kind != expected[i] || step.DurationMS < 0 || len(step.Target) > 512 || strings.ContainsRune(step.Target, 0) {
			return false
		}
		switch {
		case failed && step.Status == "skipped" && step.DurationMS == 0:
		case !failed && step.Status == "passed":
		case !failed && step.Status == "failed":
			failed = true
		default:
			return false
		}
	}
	return passed != failed
}
