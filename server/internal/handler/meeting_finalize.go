package handler

import (
	"encoding/json"
	"net/http"

	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func (h *Handler) FinishMeeting(w http.ResponseWriter, r *http.Request) {
	meeting, ok := h.loadOwnRecording(w, r)
	if !ok {
		return
	}
	if meeting.Status == "ready" {
		writeJSON(w, http.StatusOK, meetingResponse(meeting, nil, false))
		return
	}
	if meeting.Status != "recording" && meeting.Status != "paused" {
		writeError(w, http.StatusConflict, "meeting is not recording")
		return
	}
	segments, err := h.Queries.ListMeetingSegments(r.Context(), meeting.ID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load meeting segments")
		return
	}
	if len(segments) == 0 {
		writeError(w, http.StatusBadRequest, "meeting has no transcript")
		return
	}
	transcript := meetingTranscript(segments)
	organization := organizeMeeting(r.Context(), h.LLM, transcript, meeting.StartedAt.Time)
	projectID := meeting.ProjectID
	source := "automatic"
	if projectID.Valid {
		source = "project"
	}
	if meeting.SourceChatSessionID.Valid {
		source = "chat"
	}
	// A chat's unbound project is an explicit part of its starting scope.
	// Only a standalone recording can be classified from the transcript.
	if !projectID.Valid && !meeting.SourceChatSessionID.Valid && meeting.SourceType == "workspace" {
		hidden, ok := h.requestHiddenProjects(w, r, uuidToString(meeting.WorkspaceID))
		if !ok {
			return
		}
		projects, err := h.Queries.ListProjects(r.Context(), db.ListProjectsParams{WorkspaceID: meeting.WorkspaceID})
		if err != nil {
			writeError(w, http.StatusInternalServerError, "failed to classify meeting project")
			return
		}
		visible := projects[:0]
		for _, project := range projects {
			if hidden.CanSeeProject(project.ID) {
				visible = append(visible, project)
			}
		}
		if project, found := chooseMeetingProject(visible, transcript+"\n"+organization.ProjectHint); found {
			projectID = project.ID
		}
	}
	decisions, err := json.Marshal(organization.Decisions)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to organize meeting decisions")
		return
	}
	actionItems, err := json.Marshal(organization.ActionItems)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to organize meeting action items")
		return
	}
	classification, err := json.Marshal(map[string]any{
		"topic":              organization.Topic,
		"project_id":         uuidToOptionalString(projectID),
		"project_confidence": map[bool]string{true: "high", false: "none"}[projectID.Valid],
		"source":             source,
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to classify meeting")
		return
	}
	updated, err := h.Queries.FinalizeMeetingSession(r.Context(), db.FinalizeMeetingSessionParams{
		ID: meeting.ID, WorkspaceID: meeting.WorkspaceID, Status: "ready", Title: organization.Title,
		Topic: organization.Topic, ProjectID: projectID, Transcript: transcript, Summary: organization.Summary,
		Decisions: decisions, ActionItems: actionItems, Classification: classification, UpdatedAt: meeting.UpdatedAt,
	})
	if err != nil {
		meetingWriteFailed(w, err, "failed to finalize meeting")
		return
	}
	writeJSON(w, http.StatusOK, meetingResponse(updated, segments, true))
}

func (h *Handler) CancelMeeting(w http.ResponseWriter, r *http.Request) {
	meeting, ok := h.loadOwnRecording(w, r)
	if !ok {
		return
	}
	if meeting.Status == "ready" || meeting.Status == "cancelled" {
		writeJSON(w, http.StatusOK, meetingResponse(meeting, nil, false))
		return
	}
	updated, err := h.Queries.UpdateMeetingSessionStatus(r.Context(), db.UpdateMeetingSessionStatusParams{
		ID: meeting.ID, WorkspaceID: meeting.WorkspaceID, Status: "cancelled",
	})
	if err != nil {
		meetingWriteFailed(w, err, "failed to cancel meeting")
		return
	}
	writeJSON(w, http.StatusOK, meetingResponse(updated, nil, false))
}
