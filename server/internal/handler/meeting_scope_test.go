package handler

import (
	"errors"
	"net/http"
	"net/url"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/middleware"
	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func TestMeetingPinsSourceProjectAndTranscription(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	runtimeID := handlerTestRuntimeID(t)
	agent := dbfx.Agent(t, "Meeting host", runtimeID)
	project := dbfx.Project(t, "Source project")
	other := dbfx.Project(t, "Other project")
	session := dbfx.ChatSession(t, agent, testutil.Cols{"project_id": project, "runtime_id": runtimeID})
	post := func(data map[string]any, status int) MeetingResponse {
		r := withChatTestWorkspaceCtx(t, newRequest(http.MethodPost, "/meetings", data))
		result := testutil.Call(t, testHandler.CreateMeeting, r).Want(status)
		var response MeetingResponse
		if status == http.StatusCreated {
			result.JSON(&response)
			dbfx.Cleanup(t, "DELETE FROM meeting_session WHERE id=$1", response.ID)
		}
		return response
	}
	post(map[string]any{"transcription_source": "runtime"}, http.StatusBadRequest)
	post(map[string]any{"transcription_source": "device", "runtime_id": runtimeID}, http.StatusBadRequest)
	post(map[string]any{"source_type": "chat", "source_chat_session_id": session, "project_id": other}, http.StatusConflict)
	meeting := post(map[string]any{"source_type": "chat", "source_chat_session_id": session, "transcription_source": "device"}, http.StatusCreated)
	if meeting.ProjectID != project || meeting.RuntimeID != "" || meeting.SourceAgentID != agent {
		t.Fatalf("incorrect source scope: %+v", meeting)
	}
	request := func(data any) *http.Request {
		return withURLParam(withChatTestWorkspaceCtx(t, newRequest(http.MethodPost, "/meetings", data)), "meetingId", meeting.ID)
	}
	dbfx.Cleanup(t, "DELETE FROM meeting_segment WHERE meeting_id=$1", meeting.ID)
	testutil.Call(t, testHandler.AppendMeetingSegment, request(map[string]any{"sequence": 0, "text": "Other project", "is_final": true})).Want(http.StatusOK)
	var ready MeetingResponse
	testutil.Call(t, testHandler.FinishMeeting, request(nil)).Want(http.StatusOK).JSON(&ready)
	if ready.ProjectID != project || ready.Status != "ready" {
		t.Fatalf("meeting changed project: %+v", ready)
	}
	export := func(project, version string, status int) {
		r := request(nil)
		r.Method = http.MethodGet
		r.URL.RawQuery = url.Values{"expected_project_id": {project}, "expected_updated_at": {version}}.Encode()
		result := testutil.Call(t, testHandler.GetMeetingFile, r).Want(status)
		if status == http.StatusOK {
			var data map[string]string
			result.JSON(&data)
			if data["id"] != ready.ID || data["workspace_id"] != testWorkspaceID || data["project_id"] != project ||
				data["updated_at"] != version || data["status"] != "ready" || data["markdown"] == "" {
				t.Fatalf("unexpected export metadata")
			}
		}
	}
	export(project, ready.UpdatedAt, http.StatusOK)
	export(other, ready.UpdatedAt, http.StatusConflict)
	export("", ready.UpdatedAt, http.StatusConflict)
	export(project, meeting.UpdatedAt, http.StatusConflict)
	var moved MeetingResponse
	testutil.Call(t, testHandler.UpdateMeeting, request(map[string]string{"project_id": other, "expected_updated_at": ready.UpdatedAt})).Want(200).JSON(&moved)
	export(project, ready.UpdatedAt, http.StatusConflict)
	export(other, moved.UpdatedAt, http.StatusOK)
	testutil.Call(t, testHandler.GetMeetingFile, request(nil)).Want(200)
	explicit := post(map[string]any{"source_type": "workspace", "project_id": other}, http.StatusCreated)
	if explicit.ProjectID != other {
		t.Fatal("explicit project was discarded")
	}
}

func TestMeetingRecordingOwnershipAndFinalizationFence(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	ctx := t.Context()
	ws := parseUUID(testWorkspaceID)
	res := testutil.Call(t, testHandler.CreateMeeting, withChatTestWorkspaceCtx(t,
		newRequest(http.MethodPost, "/meetings", map[string]string{"transcription_source": "device"}))).Want(http.StatusCreated)
	var meeting MeetingResponse
	res.JSON(&meeting)
	dbfx.Cleanup(t, "DELETE FROM meeting_session WHERE id=$1", meeting.ID)
	dbfx.Cleanup(t, "DELETE FROM meeting_segment WHERE meeting_id=$1", meeting.ID)
	other := dbfx.User(t, "Another recorder", "meeting-"+uuid.NewString()+"@example.test")
	dbfx.Member(t, testWorkspaceID, other, "member")
	peer, err := testHandler.Queries.GetMemberByUserAndWorkspace(ctx, db.GetMemberByUserAndWorkspaceParams{
		UserID: parseUUID(other), WorkspaceID: ws,
	})
	if err != nil {
		t.Fatal(err)
	}
	request := func(body any) *http.Request {
		return withURLParam(withChatTestWorkspaceCtx(t, newRequest(http.MethodPost, "/meetings", body)), "meetingId", meeting.ID)
	}
	data := map[string]any{"sequence": 0, "text": "First segment", "end_ms": 500, "is_final": true}
	for _, handler := range []http.HandlerFunc{testHandler.AppendMeetingSegment, testHandler.FinishMeeting, testHandler.CancelMeeting} {
		req := request(data)
		req.Header.Set("X-User-ID", other)
		req = req.WithContext(middleware.SetMemberContext(req.Context(), testWorkspaceID, peer))
		testutil.Call(t, handler, req).Want(http.StatusForbidden)
	}
	testutil.Call(t, testHandler.DeleteMeeting, request(nil)).Want(http.StatusConflict)
	var first, replay MeetingSegmentResponse
	testutil.Call(t, testHandler.AppendMeetingSegment, request(data)).Want(http.StatusOK).JSON(&first)
	testutil.Call(t, testHandler.AppendMeetingSegment, request(data)).Want(http.StatusOK).JSON(&replay)
	if first.ID == "" || first.ID != replay.ID {
		t.Fatal("retry replaced the segment")
	}
	data["text"] = "Replacement"
	testutil.Call(t, testHandler.AppendMeetingSegment, request(data)).Want(http.StatusConflict)
	current := func() db.MeetingSession {
		row, err := testHandler.Queries.GetMeetingSession(ctx, db.GetMeetingSessionParams{ID: parseUUID(meeting.ID), WorkspaceID: ws})
		if err != nil {
			t.Fatal(err)
		}
		return row
	}
	// The external organizer may finish after another segment or a cancellation.
	finalize := func(before db.MeetingSession) {
		_, err := testHandler.Queries.FinalizeMeetingSession(ctx, db.FinalizeMeetingSessionParams{
			ID: before.ID, WorkspaceID: ws, Status: "ready", UpdatedAt: before.UpdatedAt,
			Decisions: []byte("[]"), ActionItems: []byte("[]"), Classification: []byte("{}"),
		})
		if !errors.Is(err, pgx.ErrNoRows) {
			t.Fatalf("stale finalization succeeded or failed unexpectedly: %v", err)
		}
	}
	before := current()
	data["sequence"] = 1
	testutil.Call(t, testHandler.AppendMeetingSegment, request(data)).Want(http.StatusOK)
	finalize(before)
	before = current()
	testutil.Call(t, testHandler.CancelMeeting, request(nil)).Want(http.StatusOK)
	finalize(before)
	_, err = testHandler.Queries.AppendMeetingSegment(ctx, db.AppendMeetingSegmentParams{
		MeetingID: before.ID, WorkspaceID: ws, Sequence: 2, Text: "Late segment", IsFinal: true,
	})
	if !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("late segment result: %v", err)
	}
	if current().Status != "cancelled" {
		t.Fatal("cancelled recording became ready")
	}
	var updated MeetingResponse
	testutil.Call(t, testHandler.UpdateMeeting, request(map[string]string{"title": "First edit"})).Want(http.StatusOK).JSON(&updated)
	testutil.Call(t, testHandler.UpdateMeeting, request(map[string]string{
		"title": "Stale edit", "expected_updated_at": meeting.UpdatedAt,
	})).Want(http.StatusConflict)
	if current().Title != updated.Title {
		t.Fatal("stale edit persisted")
	}
	testutil.Call(t, testHandler.DeleteMeeting, request(nil)).Want(http.StatusNoContent)
}

func TestMeetingVisibilityAppliedBeforeLimit(t *testing.T) {
	if testHandler == nil {
		t.Skip("database not available")
	}
	ctx := t.Context()
	hidden := parseUUID(dbfx.Project(t, "Hidden meeting project"))
	visible := parseUUID(dbfx.Project(t, "Visible meeting project"))
	label := "meeting-" + uuid.NewString()
	ws := parseUUID(testWorkspaceID)
	for _, projectID := range []pgtype.UUID{visible, hidden} {
		row, err := testHandler.Queries.CreateMeetingSession(ctx, db.CreateMeetingSessionParams{
			WorkspaceID: ws, CreatorID: parseUUID(testUserID), SourceType: "workspace", ProjectID: projectID,
			Language: "auto", Timezone: "UTC",
		})
		if err != nil {
			t.Fatal(err)
		}
		dbfx.Cleanup(t, "DELETE FROM meeting_session WHERE id=$1", row.ID)
		if _, err := testPool.Exec(ctx, "UPDATE meeting_session SET title=$2 WHERE id=$1", row.ID, label); err != nil {
			t.Fatal(err)
		}
	}
	rows, err := testHandler.Queries.ListMeetingSessions(ctx, db.ListMeetingSessionsParams{
		WorkspaceID: ws, Search: label, HiddenProjectIds: []pgtype.UUID{hidden}, Limit: 1,
	})
	if err != nil || len(rows) != 1 || rows[0].ProjectID != visible {
		t.Fatalf("visible rows = %v, error = %v", rows, err)
	}
}

func TestMeetingUnboundChatKeepsStartingScope(t *testing.T) {
	requireDB(t)
	rt := handlerTestRuntimeID(t)
	agent := dbfx.Agent(t, "Recorder", rt)
	project := dbfx.Project(t, "Separate room")
	chat := dbfx.ChatSession(t, agent, testutil.Cols{"runtime_id": rt, "explicitly_created_at": testutil.Raw("now()")})
	var start MeetingResponse
	testutil.Call(t, testHandler.CreateMeeting, withChatTestWorkspaceCtx(t, newRequest("POST", "/meetings", map[string]any{"source_type": "chat", "source_chat_session_id": chat, "transcription_source": "device"}))).Want(201).JSON(&start)
	dbfx.Cleanup(t, "DELETE FROM meeting_session WHERE id=$1", start.ID)
	dbfx.Cleanup(t, "DELETE FROM meeting_segment WHERE meeting_id=$1", start.ID)
	call := func(data any) *http.Request {
		return withURLParam(withChatTestWorkspaceCtx(t, newRequest("POST", "/meetings", data)), "meetingId", start.ID)
	}
	testutil.Call(t, testHandler.AppendMeetingSegment, call(map[string]any{"sequence": 0, "is_final": true, "text": "Separate room. Separate room project review."})).Want(200)
	testutil.Call(t, testHandler.UpdateChatSession, withURLParam(withChatTestWorkspaceCtx(t, newRequest("PATCH", "/session", map[string]any{"project_id": project})), "sessionId", chat)).Want(200)
	var finish MeetingResponse
	testutil.Call(t, testHandler.FinishMeeting, call(nil)).Want(200).JSON(&finish)
	if start.ProjectID != "" || finish.ProjectID != "" {
		t.Fatalf("unbound meeting followed a later project binding or transcript hint: %q -> %q", start.ProjectID, finish.ProjectID)
	}
}
