package protocol

import (
	"encoding/json"
	"errors"
	"net/url"
	"regexp"
	"strings"
	"time"
)

const (
	DaemonCapabilityJevV1         = "jev-models-v1"
	MapikaDecider2BRevision       = "7614a6c7ea5a047aa7d7bcfb1a0015469381c3e3"
	MapikaDecider4BRevision       = "585473dec4fa93f0325c2bf02dda7273b61f44c1"
	MapikaDecider2BLegacyRevision = "533964dae8be954c5b5e19fa4948e48408094c1e"
	EventJevOperation             = "jev:operation"
	EventJevResult                = "jev:result"
)

var huggingFaceModelID = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,95}/[A-Za-z0-9][A-Za-z0-9._-]{0,95}$`)
var huggingFaceRevision = regexp.MustCompile(`^[a-f0-9]{40}$`)

func ValidLocalJevModel(id, revision string) bool {
	return huggingFaceModelID.MatchString(id) && !strings.Contains(id, "..") && huggingFaceRevision.MatchString(revision)
}

type WorkspaceJevConfig struct {
	Source         string `json:"source"`
	ModelID        string `json:"model_id,omitempty"`
	ModelRevision  string `json:"model_revision,omitempty"`
	Device         string `json:"device,omitempty"`
	Endpoint       string `json:"endpoint,omitempty"`
	CredentialEnv  string `json:"credential_env,omitempty"`
	TimeoutSeconds int    `json:"timeout_seconds"`
	Revision       int64  `json:"revision"`
}

func DefaultWorkspaceJevConfig() WorkspaceJevConfig {
	return WorkspaceJevConfig{Source: "agent_context", TimeoutSeconds: 45}
}
func (c WorkspaceJevConfig) Validate() error {
	invalid := errors.New("invalid Jev model configuration")
	if c.TimeoutSeconds < 1 || c.TimeoutSeconds > 300 || c.Revision < 0 {
		return invalid
	}
	switch c.Source {
	case "agent_context":
		if c.Endpoint != "" || c.ModelID != "" || c.CredentialEnv != "" || c.ModelRevision != "" || c.Device != "" {
			return invalid
		}
	case "local":
		if !ValidLocalJevModel(c.ModelID, c.ModelRevision) || c.Endpoint != "" || c.CredentialEnv != "" {
			return invalid
		}
		switch c.Device {
		case "auto", "cpu", "cuda", "mps":
		default:
			return invalid
		}
	case "remote":
		u, err := url.Parse(c.Endpoint)
		if err != nil || u.Scheme != "https" || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || c.ModelID == "" || len(c.ModelID) > 200 || c.Device != "" || c.ModelRevision != "" {
			return invalid
		}
		if c.CredentialEnv != "" && !regexp.MustCompile(`^JEV_[A-Z0-9_]{1,80}$`).MatchString(c.CredentialEnv) {
			return invalid
		}
	default:
		return invalid
	}
	return nil
}

type JevOperation struct {
	RuntimeEnvelope
	Action    string    `json:"action"`
	ModelID   string    `json:"model_id,omitempty"`
	Revision  string    `json:"revision,omitempty"`
	Device    string    `json:"device,omitempty"`
	Confirmed bool      `json:"confirmed"`
	Deadline  time.Time `json:"deadline"`
}
type JevResult struct {
	RuntimeEnvelope
	Data   json.RawMessage `json:"data,omitempty"`
	Reason string          `json:"reason,omitempty"`
}
