package daemon

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"os/exec"
	"strings"
	"time"

	"github.com/multica-ai/multica/server/pkg/protocol"
)

func (d *Daemon) voiceReadiness(ctx context.Context) protocol.RuntimeVoiceStatus {
	executable := strings.TrimSpace(os.Getenv("MULTICA_VOICE_TRANSCRIBER"))
	if executable != "" {
		if _, err := newCommandVoiceTranscriber(executable); err != nil {
			return protocol.RuntimeVoiceStatus{Phase: "failed"}
		}
		if _, err := exec.LookPath(executable); err != nil {
			return protocol.RuntimeVoiceStatus{Phase: "failed"}
		}
		return protocol.RuntimeVoiceStatus{Phase: "configured"}
	}
	if d.cfg.LaunchedBy != "desktop" {
		return protocol.RuntimeVoiceStatus{Phase: "unconfigured"}
	}
	path, err := desktopVoiceDescriptorPath()
	if err != nil {
		return protocol.RuntimeVoiceStatus{Phase: "unavailable"}
	}
	return desktopVoiceReadiness(ctx, path)
}

func desktopVoiceReadiness(ctx context.Context, path string) protocol.RuntimeVoiceStatus {
	unavailable := protocol.RuntimeVoiceStatus{Phase: "unavailable"}
	descriptor, err := readDesktopVoiceDescriptor(path)
	if err != nil {
		return unavailable
	}
	if !descriptor.StatusV1 {
		return protocol.RuntimeVoiceStatus{Phase: "upgrade_required"}
	}
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, descriptor.URL, nil)
	if err != nil {
		return unavailable
	}
	req.URL.Path, req.URL.RawPath = "/status", ""
	req.Header.Set("Authorization", "Bearer "+descriptor.Token)
	transport := &http.Transport{DisableKeepAlives: true}
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport, CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse }}
	response, err := client.Do(req)
	if err != nil {
		return unavailable
	}
	defer response.Body.Close()
	var status protocol.RuntimeVoiceStatus
	if response.StatusCode != http.StatusOK || json.NewDecoder(io.LimitReader(response.Body, 1024)).Decode(&status) != nil {
		return unavailable
	}
	switch status.Phase {
	case "ready", "busy", "failed", "loading":
		return protocol.RuntimeVoiceStatus{Phase: status.Phase}
	case "downloading":
		if status.Percent == nil || *status.Percent < 0 || *status.Percent > 100 {
			return unavailable
		}
		return status
	default:
		return unavailable
	}
}
