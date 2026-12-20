package handler

import (
	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"net/http"
	"testing"
)

func TestCopyChatDraftAttachmentIsIndependentAndScoped(t *testing.T) {
	if testPool == nil {
		t.Skip("test database unavailable")
	}
	h := *testHandler
	store := &mockStorage{}
	h.Storage = store
	lead := dbfx.Agent(t, "Retry with files", handlerTestRuntimeID(t))
	session := dbfx.ChatSession(t, lead, testutil.Cols{"explicitly_created_at": testutil.Raw("now()")})
	other := dbfx.ChatSession(t, lead, testutil.Cols{"explicitly_created_at": testutil.Raw("now()")})
	message := dbfx.Insert(t, "chat_message", testutil.Cols{"chat_session_id": session, "role": "user", "content": "Read"})
	url, err := store.Upload(t.Context(), "source.txt", []byte("draft"), "text/plain", "source.txt")
	if err != nil {
		t.Fatal(err)
	}
	source := dbfx.Insert(t, "attachment", testutil.Cols{"workspace_id": testWorkspaceID, "chat_session_id": session, "chat_message_id": message,
		"uploader_type": "member", "uploader_id": testUserID, "filename": "source.txt", "content_type": "text/plain", "size_bytes": 5, "url": url})
	copyRequest := func(sid string) *http.Request {
		return squadScopeReq("", http.MethodPost, "/api/chat/sessions/"+sid+"/messages/"+message+"/attachments/"+source+"/draft", nil, map[string]string{"sessionId": sid, "messageId": message, "attachmentId": source})
	}
	testutil.Call(t, h.CopyChatDraftAttachment, copyRequest(other)).Want(404)
	var draft AttachmentResponse
	testutil.Call(t, h.CopyChatDraftAttachment, copyRequest(session)).Want(200).JSON(&draft)
	if draft.ID == "" || draft.ID == source {
		t.Fatal("missing independent attachment")
	}
	dbfx.Cleanup(t, "DELETE FROM attachment WHERE id=$1", draft.ID)
	row, err := h.Queries.GetAttachment(t.Context(), db.GetAttachmentParams{ID: parseUUID(draft.ID), WorkspaceID: parseUUID(testWorkspaceID)})
	if err != nil || row.ChatMessageID.Valid || row.ChatSessionID != parseUUID(session) || row.Url == url {
		t.Fatalf("invalid draft attachment: %v", err)
	}
	if string(store.files[store.KeyFromURL(row.Url)]) != "draft" {
		t.Fatal("file content was not copied")
	}
	store.Delete(t.Context(), store.KeyFromURL(row.Url))
	if string(store.files["source.txt"]) != "draft" {
		t.Fatal("removing draft changed original content")
	}
	original, err := h.Queries.GetAttachment(t.Context(), db.GetAttachmentParams{ID: parseUUID(source), WorkspaceID: row.WorkspaceID})
	if err != nil || original.ChatMessageID != parseUUID(message) {
		t.Fatal("original attachment moved")
	}
}
