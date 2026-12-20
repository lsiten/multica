package handler

import (
	"io"
	"net/http"
	"path"

	"github.com/go-chi/chi/v5"
	"github.com/multica-ai/multica/server/internal/projectaccess"
	"github.com/multica-ai/multica/server/internal/service"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/dbid"
)

// CopyChatDraftAttachment gives a retry its own upload. An existing message
// must retain both its attachment row and its object after the draft is edited
// or deleted. Neither the source URL nor the actor is supplied by the client.
func (h *Handler) CopyChatDraftAttachment(w http.ResponseWriter, r *http.Request) {
	user, ok := requireUserID(w, r)
	if !ok {
		return
	}
	ws := h.resolveWorkspaceID(r)
	if h.Storage == nil {
		writeFeatureDisabled(w, "file_upload_not_configured", "file upload not configured")
		return
	}
	actor, id := h.resolveActor(r, user, ws)
	if actor != "member" || id != user || patBoundToOtherWorkspace(r, ws) {
		writeError(w, http.StatusForbidden, "only the original sender can copy a chat file")
		return
	}
	session, ok := h.gatePublicChatSessionForUser(w, r, user, ws, chi.URLParam(r, "sessionId"))
	if !ok {
		return
	}
	if session.Status != "active" {
		writeError(w, http.StatusConflict, "chat is archived")
		return
	}
	if !h.requireChatProjectVisible(w, r, ws, session.ProjectID, session.AgentID) {
		return
	}
	if err := h.validateChatExecutionScope(r.Context(), session.WorkspaceID, session.AgentID, session.ProjectID, session.SquadID); err != nil {
		writeChatScopeError(w, err)
		return
	}
	messageID, ok := parseUUIDOrBadRequest(w, chi.URLParam(r, "messageId"), "message_id")
	if !ok {
		return
	}
	attachmentID, ok := parseUUIDOrBadRequest(w, chi.URLParam(r, "attachmentId"), "attachment_id")
	if !ok {
		return
	}
	message, err := h.Queries.GetChatMessage(r.Context(), messageID)
	if err != nil || message.ChatSessionID != session.ID || message.Role != "user" || message.MessageKind == "channel_command" {
		writeError(w, http.StatusNotFound, "message not found")
		return
	}
	if message.TaskID.Valid {
		task, err := h.Queries.GetAgentTask(r.Context(), message.TaskID)
		if err != nil || task.ChatSessionID != session.ID || !service.ChatTaskExecutionScopeMatches(task, session, false) {
			writeError(w, http.StatusConflict, "chat scope changed")
			return
		}
	}
	source, err := h.Queries.GetAttachment(r.Context(), db.GetAttachmentParams{ID: attachmentID, WorkspaceID: session.WorkspaceID})
	if err != nil || source.ChatSessionID != session.ID || source.ChatMessageID != messageID ||
		source.UploaderType != "member" || uuidToString(source.UploaderID) != user || source.TaskID.Valid {
		writeError(w, http.StatusNotFound, "attachment not found")
		return
	}
	member, ok := h.workspaceMember(w, r, ws)
	if !ok {
		return
	}
	key := h.Storage.KeyFromURL(source.Url)
	if key == "" || source.SizeBytes < 0 || source.SizeBytes > maxUploadSize {
		writeError(w, http.StatusConflict, "attachment cannot be copied")
		return
	}
	stream, err := h.Storage.GetReader(r.Context(), key)
	if err != nil {
		writeError(w, http.StatusNotFound, "attachment unavailable")
		return
	}
	defer stream.Close()
	data, err := io.ReadAll(io.LimitReader(stream, source.SizeBytes+1))
	if err != nil || int64(len(data)) != source.SizeBytes {
		writeError(w, http.StatusConflict, "attachment could not be read")
		return
	}
	params := db.CreateAttachmentParams{
		ID: dbid.NewV7(), WorkspaceID: session.WorkspaceID, UploaderType: source.UploaderType, UploaderID: source.UploaderID,
		ChatSessionID: session.ID, Filename: source.Filename, SizeBytes: source.SizeBytes, ContentType: source.ContentType,
	}
	destination := "workspaces/" + uuidToString(session.WorkspaceID) + "/" + uuidToString(params.ID) + path.Ext(params.Filename)
	h.storeWorkspaceUpload(w, h.withWakeupActor(r), destination, data, params, !projectaccess.IsGuestRole(member.Role))
}
