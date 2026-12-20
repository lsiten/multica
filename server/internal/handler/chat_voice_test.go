package handler

import (
	"net/http"
	"testing"

	"github.com/multica-ai/multica/server/internal/daemonws"
	"github.com/multica-ai/multica/server/internal/middleware"
	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func TestVoiceHandlerAuthorizationAndValidation(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	h := *testHandler
	h.DaemonHub = daemonws.NewHub()
	runtimeID := dbfx.Runtime(t, "voice runtime", testutil.Cols{"daemon_id": "voice-daemon", "visibility": "public", "metadata": testutil.Raw(`'{"capabilities":["voice-transcription-v1"]}'::jsonb`)})
	agentID := dbfx.Agent(t, "voice agent", runtimeID)
	call := func(id string, body any, status int) {
		t.Helper()
		req := withURLParam(newRequest(http.MethodPost, "/voice/transcribe", body), "id", id)
		response := testutil.Call(t, h.TranscribeChatVoice, req).Want(status)
		if response.Header().Get("Cache-Control") != "no-store" {
			t.Fatal("missing no-store header")
		}
	}
	call(agentID, map[string]string{"mime_type": "text/html", "audio_base64": "YQ=="}, http.StatusBadRequest)
	call(agentID, map[string]string{"mime_type": "audio/webm", "audio_base64": "YQ=="}, http.StatusServiceUnavailable)
	missing := dbfx.Agent(t, "unbound voice agent", "")
	call(missing, nil, http.StatusConflict)
	archived := dbfx.Agent(t, "archived voice agent", runtimeID, testutil.Cols{"archived_at": testutil.Raw("now()")})
	call(archived, nil, http.StatusForbidden)
	oldRuntime := dbfx.Runtime(t, "old voice runtime")
	oldAgent := dbfx.Agent(t, "old voice agent", oldRuntime)
	call(oldAgent, nil, http.StatusNotImplemented)
	other := dbfx.User(t, "voice stranger", "voice-stranger@example.test")
	dbfx.Member(t, testWorkspaceID, other, "member")
	req := withURLParam(newRequestAsUser(other, http.MethodPost, "/voice/transcribe", nil), "id", agentID)
	testutil.Call(t, h.TranscribeChatVoice, req).Want(http.StatusForbidden)
}

func TestRuntimeVoiceHandlerRequiresCapability(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	h := *testHandler
	h.DaemonHub = daemonws.NewHub()
	runtimeID := dbfx.Runtime(t, "meeting voice runtime", testutil.Cols{"daemon_id": "meeting-daemon", "visibility": "public", "metadata": testutil.Raw(`'{}'::jsonb`)})
	req := withURLParam(newRequest(http.MethodPost, "/voice/transcribe", map[string]string{"mime_type": "audio/webm", "audio_base64": "YQ=="}), "runtimeId", runtimeID)
	testutil.Call(t, h.TranscribeRuntimeVoice, req).Want(http.StatusNotImplemented)
}

func TestVoiceLocaleRequiresRuntimeSupportWithoutBreakingLegacyAudio(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	h := *testHandler
	h.DaemonHub = daemonws.NewHub()
	for _, tc := range []struct {
		name, metadata, language, reason string
		status                           int
	}{
		{"legacy audio", `'{"capabilities":["voice-transcription-v1"]}'::jsonb`, "", "daemon_unavailable", http.StatusServiceUnavailable},
		{"locale on old runtime", `'{"capabilities":["voice-transcription-v1"]}'::jsonb`, "en", "voice_upgrade_required", http.StatusNotImplemented},
		{"locale on updated runtime", `'{"capabilities":["voice-transcription-v1","voice-locale-v1"]}'::jsonb`, "en", "daemon_unavailable", http.StatusServiceUnavailable},
	} {
		t.Run(tc.name, func(t *testing.T) {
			runtimeID := dbfx.Runtime(t, "locale voice runtime", testutil.Cols{"daemon_id": "locale-daemon", "visibility": "public", "metadata": testutil.Raw(tc.metadata)})
			agentID := dbfx.Agent(t, "locale voice agent", runtimeID)
			body := map[string]string{"mime_type": "audio/webm", "audio_base64": "YQ=="}
			if tc.language != "" {
				body["language"] = tc.language
			}
			for _, target := range []struct {
				name, param, id string
				handle          http.HandlerFunc
			}{{"chat", "id", agentID, h.TranscribeChatVoice}, {"meeting", "runtimeId", runtimeID, h.TranscribeRuntimeVoice}} {
				t.Run(target.name, func(t *testing.T) {
					req := withURLParam(newRequest(http.MethodPost, "/voice/transcribe", body), target.param, target.id)
					var result struct {
						Error string `json:"error"`
					}
					testutil.Call(t, target.handle, req).Want(tc.status).JSON(&result)
					if result.Error != tc.reason {
						t.Fatalf("reason=%q want=%q", result.Error, tc.reason)
					}
				})
			}
		})
	}
}

func TestPinnedVoiceChecksAgentAndRuntimeIndependently(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	h := *testHandler
	h.DaemonHub = daemonws.NewHub()
	bound := dbfx.Runtime(t, "bound voice host")
	target := dbfx.Runtime(t, "selected voice host", testutil.Cols{"daemon_id": "selected-voice", "visibility": "public", "metadata": testutil.Raw(`'{"capabilities":["voice-transcription-v1"]}'::jsonb`)})
	agent := dbfx.Agent(t, "voice chat", bound)
	archived := dbfx.Agent(t, "archived voice chat", bound, testutil.Cols{"archived_at": testutil.Raw("now()")})
	call := func(query string, status int) {
		t.Helper()
		req := withURLParam(newRequest(http.MethodPost, "/voice/transcribe?"+query, map[string]string{"mime_type": "audio/webm", "audio_base64": "YQ=="}), "runtimeId", target)
		testutil.Call(t, h.TranscribeRuntimeVoice, req).Want(status)
	}
	call("agent_id="+archived, http.StatusForbidden)
	call("agent_id="+agent+"&follow_agent=true", http.StatusConflict)
	call("agent_id="+agent, http.StatusServiceUnavailable)
	other := dbfx.User(t, "Voice member", "voice-scope-member@example.test")
	dbfx.Member(t, testWorkspaceID, other, "member")
	req := withURLParam(newRequestAsUser(other, http.MethodGet, "/voice/status", nil), "runtimeId", target)
	var status struct {
		Phase string `json:"phase"`
	}
	testutil.Call(t, h.GetRuntimeVoiceStatus, req).Want(http.StatusOK).JSON(&status)
	if status.Phase != "upgrade_required" {
		t.Fatalf("unexpected probe %q", status.Phase)
	}
	req = withURLParam(newRequestAsUser(other, http.MethodPost, "/environments/execute", map[string]string{"action": "inventory"}), "runtimeId", target)
	member, err := h.Queries.GetMemberByUserAndWorkspace(t.Context(), db.GetMemberByUserAndWorkspaceParams{WorkspaceID: parseUUID(testWorkspaceID), UserID: parseUUID(other)})
	if err != nil {
		t.Fatal(err)
	}
	req = req.WithContext(middleware.SetMemberContext(req.Context(), testWorkspaceID, member))
	testutil.Call(t, h.ForwardRuntimeEnvironment, req).Want(http.StatusForbidden)
}
