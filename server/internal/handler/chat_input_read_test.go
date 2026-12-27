package handler

import (
	"net/http"
	"testing"

	"github.com/multica-ai/multica/server/internal/testutil"
)

func TestChatRetryInputAndMessageSource(t *testing.T) {
	requireDB(t)
	sessionID, taskID, _ := newChatSupplementFixture(t, true)
	history := seedQuoteHistory(t, sessionID)
	sent := sendChatGuidance(t, sessionID, map[string]any{"steer": true, "content": "Do not publish", "autonomy_policy": nil, "quoted_message_id": history.planA})
	if !sent.Steered || sent.TaskID != taskID {
		t.Fatal("not steered")
	}
	var wire map[string]any
	req := withURLParam(newOwnerDaemonRequest(http.MethodPost, "/claim", nil), "taskId", taskID)
	testutil.Call(t, testHandler.ClaimTaskSupplement, req).Want(200).JSON(&wire)
	if wire["comment_id"] != sent.MessageID {
		t.Fatal("wrong supplement")
	}
	req = withURLParams(newOwnerDaemonRequest(http.MethodPost, "/ack", map[string]any{"delivered": true}), "taskId", taskID, "commentId", sent.MessageID)
	testutil.Call(t, testHandler.AckTaskSupplement, req).Want(200)

	pending := sendChatGuidance(t, sessionID, map[string]any{"steer": true, "content": "Keep for next time", "autonomy_policy": nil})
	if !pending.Steered {
		t.Fatal("expected a pending supplement")
	}
	if _, err := testHandler.TaskService.FailTask(t.Context(), parseUUID(taskID), "failed", "", "", "", "agent_error", false, "", ""); err != nil {
		t.Fatal(err)
	}
	request := func(session, param, id string) *http.Request {
		return withURLParams(withChatTestWorkspaceCtx(t, newRequest("GET", "/messages", nil)), "sessionId", session, param, id)
	}
	var input []ChatMessageResponse
	testutil.Call(t, testHandler.GetChatRetryInput, request(sessionID, "taskId", taskID)).Want(200).JSON(&input)
	if len(input) != 2 || input[1].ID != sent.MessageID || input[1].Content != "Do not publish" || input[0].ID == pending.MessageID {
		t.Fatalf("expected only the original and delivered supplement: %+v", input)
	}
	if quote := input[1].QuotedMessage; input[0].QuotedMessage != nil || quote == nil || quote.ID != history.planA || quote.Role != "assistant" || quote.Content != "Plan A: headline is Welcome back" {
		t.Fatalf("retry lost or misplaced the quote: %+v", input)
	}
	dbfx.Exec(t, `DELETE FROM chat_message WHERE id=$1`, history.planA)
	var afterDelete []ChatMessageResponse
	testutil.Call(t, testHandler.GetChatRetryInput, request(sessionID, "taskId", taskID)).Want(200).JSON(&afterDelete)
	if len(afterDelete) != 2 || afterDelete[1].QuotedMessage == nil || !afterDelete[1].QuotedMessage.Unavailable || afterDelete[1].QuotedMessage.Content != "" {
		t.Fatalf("expected an unavailable quote after deletion: %+v", afterDelete)
	}
	var ref struct {
		ID        string `json:"message_id"`
		CreatedAt string `json:"created_at"`
		Role      string `json:"role"`
	}
	testutil.Call(t, testHandler.GetChatMessageSource, request(sessionID, "messageId", sent.MessageID)).Want(200).JSON(&ref)
	if ref.ID != sent.MessageID || ref.CreatedAt != input[1].CreatedAt || ref.Role != "user" {
		t.Fatalf("incorrect message identity %+v", ref)
	}
	other, _, _ := newChatSupplementFixture(t, true)
	testutil.Call(t, testHandler.GetChatRetryInput, request(other, "taskId", taskID)).Want(404)
	testutil.Call(t, testHandler.GetChatMessageSource, request(other, "messageId", sent.MessageID)).Want(404)
	testutil.Call(t, testHandler.GetChatMessageSource, request(sessionID, "messageId", "invalid")).Want(400)
}
