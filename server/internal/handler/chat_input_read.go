package handler

import (
	"net/http"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5/pgtype"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func (h *Handler) chatInputSession(w http.ResponseWriter, r *http.Request) (db.ChatSession, bool) {
	user, ok := requireUserID(w, r)
	if !ok {
		return db.ChatSession{}, false
	}
	ws := ctxWorkspaceID(r.Context())
	session, ok := h.gatePublicChatSessionForUser(w, r, user, ws, chi.URLParam(r, "sessionId"))
	if !ok || !h.requireChatProjectVisible(w, r, ws, session.ProjectID, session.AgentID) {
		return db.ChatSession{}, false
	}
	return session, true
}

// GetChatRetryInput resolves the owner on the server. The visible page can
// contain only the failed result, or only the very last supplement.
func (h *Handler) GetChatRetryInput(w http.ResponseWriter, r *http.Request) {
	session, ok := h.chatInputSession(w, r)
	if !ok {
		return
	}
	id, ok := parseUUIDOrBadRequest(w, chi.URLParam(r, "taskId"), "task id")
	if !ok {
		return
	}
	task, err := h.Queries.GetAgentTask(r.Context(), id)
	if err != nil || task.ChatSessionID != session.ID || task.Status != "failed" {
		writeError(w, http.StatusNotFound, "failed chat task not found")
		return
	}
	input := task.ChatInputTaskID
	if !input.Valid {
		input = task.ID
	}
	messages, err := h.Queries.ListChatRetryInput(r.Context(), db.ListChatRetryInputParams{
		SessionID: session.ID, InputID: input, FailedTaskID: task.ID, WasRetried: task.RetryOfTaskID.Valid && task.StartedAt.Valid,
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load chat input")
		return
	}
	if len(messages) == 0 {
		writeError(w, http.StatusNotFound, "chat input unavailable")
		return
	}
	ids := make([]pgtype.UUID, 0, len(messages))
	var quotedIDs []pgtype.UUID
	for _, m := range messages {
		ids = append(ids, m.ID)
		if m.QuotedMessageID.Valid {
			quotedIDs = append(quotedIDs, m.QuotedMessageID)
		}
	}
	attachments := h.groupChatMessageAttachments(r.Context(), uuidToString(session.WorkspaceID), ids)
	if attachments == nil {
		writeError(w, http.StatusInternalServerError, "failed to load chat attachments")
		return
	}
	quotes := h.chatQuotePreviews(r.Context(), session.ID, session.WorkspaceID, quotedIDs)
	response := make([]ChatMessageResponse, 0, len(messages))
	for _, m := range messages {
		item := chatMessageToResponse(m, attachments[uuidToString(m.ID)])
		item.InputTaskID = uuidToPtr(input)
		item.QuotedMessage = quotes[m.QuotedMessageID]
		response = append(response, item)
	}
	writeJSON(w, http.StatusOK, response)
}

// GetChatMessageSource checks the current reader's access and returns only
// the identities needed to validate a quote, never replacement quote text.
func (h *Handler) GetChatMessageSource(w http.ResponseWriter, r *http.Request) {
	session, ok := h.chatInputSession(w, r)
	if !ok {
		return
	}
	id, ok := parseUUIDOrBadRequest(w, chi.URLParam(r, "messageId"), "message id")
	if !ok {
		return
	}
	row, err := h.Queries.GetChatMessage(r.Context(), id)
	if err != nil || row.ChatSessionID != session.ID || row.MessageKind == "channel_command" ||
		row.MessageKind == "onboarding_kickoff" || row.MessageKind == "wakeup" {
		writeError(w, http.StatusNotFound, "message not found")
		return
	}
	attachments, err := h.Queries.ListAttachmentsByChatMessageIDs(r.Context(), db.ListAttachmentsByChatMessageIDsParams{
		WorkspaceID: session.WorkspaceID, Column1: []pgtype.UUID{id},
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to check message attachments")
		return
	}
	ids := make([]string, 0, len(attachments))
	for _, file := range attachments {
		ids = append(ids, uuidToString(file.ID))
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"workspace_id": uuidToString(session.WorkspaceID), "chat_session_id": uuidToString(session.ID),
		"message_id": uuidToString(row.ID), "role": row.Role, "created_at": timestampToString(row.CreatedAt),
		"author_id": uuidToPtr(row.AuthorID), "attachment_ids": ids,
	})
}
