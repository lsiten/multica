package handler

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/multica-ai/multica/server/internal/daemonws"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

// TranscribeChatVoice forwards bounded audio without creating a chat, task, attachment, or database row.
func (h *Handler) TranscribeChatVoice(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if isMachineCredentialActor(r) {
		writeError(w, http.StatusForbidden, "human actor required")
		return
	}
	agent, ok := h.voiceAgent(w, r, chi.URLParam(r, "id"))
	if !ok {
		return
	}
	if !agent.RuntimeID.Valid {
		writeError(w, http.StatusConflict, "runtime_required")
		return
	}
	rt, _, ok := h.requireRuntimeReadAccess(w, r, "chat_voice", uuidToString(agent.RuntimeID))
	if !ok {
		return
	}
	if rt.WorkspaceID != agent.WorkspaceID {
		writeError(w, http.StatusForbidden, "agent_unavailable")
		return
	}
	h.transcribeOnRuntime(w, r, rt)
}

func (h *Handler) voiceAgent(w http.ResponseWriter, r *http.Request, agentID string) (db.Agent, bool) {
	agent, ok := h.loadAgentForUser(w, r, agentID)
	if !ok {
		return db.Agent{}, false
	}
	workspaceID := uuidToString(agent.WorkspaceID)
	userID := requestUserID(r)
	actorType, actorID := h.resolveActor(r, userID, workspaceID)
	if agent.ArchivedAt.Valid || !h.canInvokeAgent(r.Context(), agent, actorType, actorID, h.invokeOriginatorFromRequest(r, actorType, actorID), workspaceID) {
		writeError(w, http.StatusForbidden, "agent_unavailable")
		return db.Agent{}, false
	}
	return agent, true
}

// TranscribeRuntimeVoice pins the destination in the URL. When invoked from a
// chat, the agent invocation gate still applies independently of the host.
func (h *Handler) TranscribeRuntimeVoice(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if isMachineCredentialActor(r) {
		writeError(w, http.StatusForbidden, "human actor required")
		return
	}
	runtimeID := chi.URLParam(r, "runtimeId")
	rt, _, ok := h.requireRuntimeReadAccess(w, r, "meeting_voice", runtimeID)
	if !ok {
		return
	}
	if id := r.URL.Query().Get("agent_id"); id != "" {
		agent, ok := h.voiceAgent(w, r, id)
		if !ok {
			return
		}
		if agent.WorkspaceID != rt.WorkspaceID {
			writeError(w, http.StatusNotFound, "runtime not found")
			return
		}
		if r.URL.Query().Get("follow_agent") == "true" && agent.RuntimeID != rt.ID {
			writeError(w, http.StatusConflict, "voice_runtime_changed")
			return
		}
	}
	h.transcribeOnRuntime(w, r, rt)
}

func (h *Handler) transcribeOnRuntime(w http.ResponseWriter, r *http.Request, rt db.AgentRuntime) {
	if !runtimeHasCapability(rt.Metadata, protocol.DaemonCapabilityVoiceTranscriptionV1) {
		writeError(w, http.StatusNotImplemented, "voice_upgrade_required")
		return
	}
	if rt.Status != "online" || !rt.DaemonID.Valid || h.DaemonHub == nil {
		writeError(w, http.StatusServiceUnavailable, "daemon_unavailable")
		return
	}
	var audio protocol.VoiceAudio
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, protocol.MaxVoiceRequestBytes))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&audio) != nil || decoder.Decode(new(json.RawMessage)) != io.EOF {
		writeError(w, http.StatusBadRequest, "invalid_audio")
		return
	}
	if _, err := audio.Decode(); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_audio")
		return
	}
	if audio.Language != "" && !runtimeHasCapability(rt.Metadata, protocol.DaemonCapabilityVoiceLocaleV1) {
		writeError(w, http.StatusNotImplemented, "voice_upgrade_required")
		return
	}
	if (audio.Language == "pt-BR" || audio.Language == "pt" || audio.Language == "yue") &&
		!runtimeHasCapability(rt.Metadata, protocol.DaemonCapabilityVoiceLocaleV2) {
		writeError(w, http.StatusNotImplemented, "voice_upgrade_required")
		return
	}
	result, err := h.DaemonHub.TranscribeVoice(r.Context(), uuidToString(rt.WorkspaceID), uuidToString(rt.ID), rt.DaemonID.String, audio)
	if err != nil {
		switch {
		case errors.Is(err, daemonws.ErrMirrorCapacity):
			writeError(w, http.StatusTooManyRequests, "voice_busy")
		case errors.Is(err, context.DeadlineExceeded):
			writeError(w, http.StatusGatewayTimeout, "voice_timeout")
		case errors.Is(err, context.Canceled):
			return
		default:
			writeError(w, http.StatusServiceUnavailable, "daemon_unavailable")
		}
		return
	}
	if result.Reason != "" {
		writeError(w, http.StatusServiceUnavailable, result.Reason)
		return
	}
	writeJSON(w, http.StatusOK, struct {
		Text string `json:"text"`
	}{Text: result.Text})
}

// GetRuntimeVoiceStatus exposes a single read-only probe to people allowed to
// use the runtime. Environment management remains restricted to its owner.
func (h *Handler) GetRuntimeVoiceStatus(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if isMachineCredentialActor(r) {
		writeError(w, http.StatusForbidden, "human actor required")
		return
	}
	rt, _, ok := h.requireRuntimeReadAccess(w, r, "voice_status", chi.URLParam(r, "runtimeId"))
	if !ok {
		return
	}
	if rt.Status != "online" || !rt.DaemonID.Valid {
		writeJSON(w, http.StatusOK, protocol.RuntimeVoiceStatus{Phase: "offline"})
		return
	}
	if !runtimeHasCapability(rt.Metadata, protocol.DaemonCapabilityVoiceTranscriptionV1) ||
		!runtimeHasCapability(rt.Metadata, protocol.DaemonCapabilityVoiceStatusV1) {
		writeJSON(w, http.StatusOK, protocol.RuntimeVoiceStatus{Phase: "upgrade_required"})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 8*time.Second)
	defer cancel()
	exchange, err := h.enqueueLocalReview(ctx, protocol.LocalReviewCommand{
		WorkspaceID: uuidToString(rt.WorkspaceID), RuntimeID: uuidToString(rt.ID), ActorID: requestUserID(r),
		Action: "environment", Environment: &protocol.EnvironmentCommand{Action: "voice_status"},
	})
	if err != nil {
		writeError(w, http.StatusTooManyRequests, "voice_busy")
		return
	}
	result, err := h.localReviewRelay.wait(ctx, exchange)
	var status protocol.RuntimeVoiceStatus
	if err != nil || result.Error != "" || json.Unmarshal(result.Page, &status) != nil {
		writeError(w, http.StatusServiceUnavailable, "daemon_unavailable")
		return
	}
	writeJSON(w, http.StatusOK, status.Public())
}
