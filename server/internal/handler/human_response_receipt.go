package handler

import (
	"context"
	"encoding/json"
	"log/slog"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/service"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

// Membership marks a formal answer. Only text replies carry the additional
// receipt label, so a present nil entry still protects a card response.
func (h *Handler) chatHumanResponses(ctx context.Context, workspaceID, sessionID pgtype.UUID, ids []pgtype.UUID) map[string]*service.HumanResponseReceipt {
	if len(ids) == 0 {
		return nil
	}
	rows, err := h.Queries.ListChatHumanResponses(ctx, db.ListChatHumanResponsesParams{
		WorkspaceID: workspaceID, ChatSessionID: sessionID, MessageIds: ids,
	})
	if err != nil {
		slog.Error("failed to load chat human responses", "error", err)
		return nil
	}
	result := make(map[string]*service.HumanResponseReceipt, len(rows))
	for _, row := range rows {
		result[row.ReplyID] = service.ResponseReceipt(row.HumanRequest)
	}
	return result
}

func (h *Handler) humanResponseReceipts(ctx context.Context, workspaceID pgtype.UUID, ids []pgtype.UUID) map[string]*service.HumanResponseReceipt {
	result := map[string]*service.HumanResponseReceipt{}
	if len(ids) == 0 {
		return result
	}
	keys := make([]string, len(ids))
	for i, id := range ids {
		keys[i] = uuidToString(id)
	}
	requests, err := h.Queries.ListHumanResponseReceipts(ctx, db.ListHumanResponseReceiptsParams{WorkspaceID: workspaceID, ReplyIds: keys})
	if err != nil {
		return result
	}
	for _, request := range requests {
		var response struct {
			Origin service.HumanReplyOrigin `json:"origin"`
		}
		if json.Unmarshal(request.Response, &response) == nil {
			result[response.Origin.ReplyID] = service.ResponseReceipt(request)
		}
	}
	return result
}
