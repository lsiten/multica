package devicepolicy

import (
	"errors"
	"regexp"
	"slices"
	"strings"

	"github.com/google/uuid"
)

var (
	ErrInvalidPolicy = errors.New("invalid test device policy")
	ErrOutsidePolicy = errors.New("device use is outside the authorized scope")
	ErrConfirmation  = errors.New("device use requires confirmation")
)

type Operation string

const (
	ReadUI     Operation = "read_ui"
	Screenshot Operation = "screenshot"
	Interact   Operation = "interact"
	Launch     Operation = "launch"
)

var operations = []Operation{ReadUI, Screenshot, Interact, Launch}

var windowsApplicationPath = regexp.MustCompile(`(?i)^[a-z]:\\(?:[a-z0-9_.() -]+\\)*[a-z0-9_.() -]+\.exe$`)

type Principal struct {
	Kind string    `json:"kind"`
	ID   uuid.UUID `json:"id"`
}

type Grant struct {
	Principal    Principal   `json:"principal"`
	Applications []string    `json:"applications"`
	Operations   []Operation `json:"operations"`
}

type Policy struct {
	AllowAutomatic       bool    `json:"allow_automatic"`
	RequiresConfirmation bool    `json:"requires_confirmation"`
	Grants               []Grant `json:"grants"`
}

func (p Policy) Validate() error {
	if len(p.Grants) > 128 {
		return ErrInvalidPolicy
	}
	for _, grant := range p.Grants {
		if grant.Principal.ID == uuid.Nil || !slices.Contains([]string{"member", "agent", "project"}, grant.Principal.Kind) ||
			len(grant.Applications) == 0 || len(grant.Applications) > 64 || !ValidOperations(grant.Operations) {
			return ErrInvalidPolicy
		}
		for _, app := range grant.Applications {
			if !ValidApplication(app) {
				return ErrInvalidPolicy
			}
		}
	}
	return nil
}

type Use struct {
	Principals     []Principal
	Application    string
	Operations     []Operation
	RuntimeAllowed bool
	Automatic      bool
	Confirmed      bool
}

func (p Policy) Authorize(use Use) error {
	if !use.RuntimeAllowed || !ValidApplication(use.Application) || len(use.Operations) == 0 || (use.Automatic && !p.AllowAutomatic) {
		return ErrOutsidePolicy
	}
	for _, grant := range p.Grants {
		if !slices.Contains(use.Principals, grant.Principal) || !slices.Contains(grant.Applications, use.Application) {
			continue
		}
		allowed := true
		for _, op := range use.Operations {
			if !slices.Contains(grant.Operations, op) {
				allowed = false
				break
			}
		}
		if allowed {
			if p.RequiresConfirmation && !use.Confirmed {
				return ErrConfirmation
			}
			return nil
		}
	}
	return ErrOutsidePolicy
}

func ValidApplication(value string) bool {
	return ValidApplicationForPlatform("windows", value)
}

func ValidApplicationForPlatform(platform, value string) bool {
	if platform == "windows" && len(value) <= 260 && windowsApplicationPath.MatchString(value) {
		parts := strings.Split(value[3:], `\`)
		return !slices.ContainsFunc(parts, func(part string) bool {
			return strings.TrimSpace(part) != part || strings.HasSuffix(part, ".")
		})
	}
	return value != "" && !strings.EqualFold(value, "root") && len(value) <= 160 && strings.IndexFunc(value, func(r rune) bool {
		return !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '.' || r == '-' || r == '_' || r == '!')
	}) < 0
}

func ValidOperations(requested []Operation) bool {
	if len(requested) == 0 || len(requested) > len(operations) {
		return false
	}
	for _, operation := range requested {
		if !slices.Contains(operations, operation) {
			return false
		}
	}
	return true
}
