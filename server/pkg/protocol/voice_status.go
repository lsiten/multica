package protocol

// RuntimeVoiceStatus reports configuration and engine state without recording audio.
type RuntimeVoiceStatus struct {
	Phase   string `json:"phase"`
	Percent *int   `json:"percent,omitempty"`
}
