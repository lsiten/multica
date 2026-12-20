package protocol

// RuntimeVoiceStatus reports configuration and engine state without recording audio.
type RuntimeVoiceStatus struct {
	Phase     string   `json:"phase"`
	Percent   *int     `json:"percent,omitempty"`
	Languages []string `json:"languages,omitempty"`
}

// Public limits shared probes to readiness and supported speech languages.
func (s RuntimeVoiceStatus) Public() RuntimeVoiceStatus {
	out := RuntimeVoiceStatus{Phase: s.Phase}
	switch s.Phase {
	case "ready", "configured", "unconfigured", "busy", "failed", "loading", "offline", "upgrade_required", "unavailable":
	case "downloading":
		if s.Percent == nil || *s.Percent < 0 || *s.Percent > 100 {
			return RuntimeVoiceStatus{Phase: "unavailable"}
		}
		out.Percent = s.Percent
	default:
		return RuntimeVoiceStatus{Phase: "unavailable"}
	}
	for _, lang := range s.Languages {
		switch lang {
		case "zh", "en", "ja", "ko", "yue", "pt", "es", "fr", "ru":
			out.Languages = append(out.Languages, lang)
		}
		if len(out.Languages) == 9 {
			break
		}
	}
	return out
}
