package handler

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/projectaccess"
	"github.com/multica-ai/multica/server/internal/service"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/dbid"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

// GroupChatMemberResponse is one participant in a group chat.
type GroupChatMemberResponse struct {
	MemberType string `json:"member_type"`
	MemberID   string `json:"member_id"`
	JoinedAt   string `json:"joined_at"`
}

func groupMemberToResponse(m db.ChatParticipant) GroupChatMemberResponse {
	return GroupChatMemberResponse{
		MemberType: m.MemberType,
		MemberID:   uuidToString(m.MemberID),
		JoinedAt:   m.JoinedAt.Time.Format("2006-01-02T15:04:05Z07:00"),
	}
}

// ListGroupParticipants returns the human/agent members of a group chat.
func (h *Handler) ListGroupParticipants(w http.ResponseWriter, r *http.Request) {
	userID, ok := requireUserID(w, r)
	if !ok {
		return
	}
	workspaceID := h.resolveWorkspaceID(r)
	sessionID := chi.URLParam(r, "sessionId")
	session, ok := h.gatePublicChatSessionForUser(w, r, userID, workspaceID, sessionID)
	if !ok {
		return
	}
	if session.Kind != "group" {
		writeError(w, http.StatusBadRequest, "not a group chat")
		return
	}
	members, err := h.Queries.ListGroupParticipants(r.Context(), session.ID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to list participants")
		return
	}
	out := make([]GroupChatMemberResponse, 0, len(members))
	for _, m := range members {
		out = append(out, groupMemberToResponse(m))
	}
	writeJSON(w, http.StatusOK, map[string]any{"participants": out})
}

type addGroupParticipantRequest struct {
	MemberType string `json:"member_type"`
	MemberID   string `json:"member_id"`
}

func (h *Handler) allowGroupParticipant(q *db.Queries, w http.ResponseWriter, r *http.Request, chat db.ChatSession, kind string, id pgtype.UUID) bool {
	ctx := r.Context()
	if kind == "agent" {
		_, err := service.ResolveGroupChatAgent(ctx, q, chat, id, chat.CreatorID)
		switch {
		case err == nil:
			return true
		case errors.Is(err, service.ErrGroupAgentUnavailable), errors.Is(err, service.ErrProjectAccessDenied):
			writeError(w, http.StatusForbidden, "group participant unavailable")
		case errors.Is(err, service.ErrExecutionAgentProject), errors.Is(err, service.ErrExecutionSquadProject),
			errors.Is(err, service.ErrExecutionAgentSquad), errors.Is(err, service.ErrExecutionSquadUnavailable):
			writeChatScopeError(w, err)
		default:
			writeError(w, http.StatusInternalServerError, "failed to resolve group access")
		}
		return false
	}
	if kind != "member" {
		writeError(w, http.StatusBadRequest, "member_type must be member or agent")
		return false
	}
	_, err := q.GetMemberByUserAndWorkspace(ctx, db.GetMemberByUserAndWorkspaceParams{UserID: id, WorkspaceID: chat.WorkspaceID})
	if errors.Is(err, pgx.ErrNoRows) {
		writeError(w, http.StatusNotFound, "group participant unavailable")
		return false
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load group member")
		return false
	}
	if chat.ProjectID.Valid {
		hidden, err := projectaccess.ForPrincipals(ctx, q, chat.WorkspaceID, id)
		if err != nil {
			writeProjectAccessError(w, r, uuidToString(chat.WorkspaceID), err)
			return false
		}
		if !hidden.CanSeeProject(chat.ProjectID) {
			writeError(w, http.StatusForbidden, "group participant unavailable")
			return false
		}
	}
	return true
}

// AddGroupParticipant adds a member to a group chat.
func (h *Handler) AddGroupParticipant(w http.ResponseWriter, r *http.Request) {
	userID, ok := requireUserID(w, r)
	if !ok {
		return
	}
	workspaceID := h.resolveWorkspaceID(r)
	sessionID := chi.URLParam(r, "sessionId")
	session, ok := h.gatePublicChatSessionForUser(w, r, userID, workspaceID, sessionID)
	if !ok {
		return
	}
	if session.Kind != "group" {
		writeError(w, http.StatusBadRequest, "not a group chat")
		return
	}
	var req addGroupParticipantRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	if session.Status != "active" {
		writeError(w, http.StatusConflict, "the chat is archived")
		return
	}
	memberID, ok := parseUUIDOrBadRequest(w, req.MemberID, "member_id")
	if !ok {
		return
	}
	tx, session, ok := h.lockGroupForMembership(w, r, session)
	if !ok {
		return
	}
	defer tx.Rollback(r.Context())
	qtx := h.Queries.WithTx(tx)
	if !h.allowGroupParticipant(qtx, w, r, session, req.MemberType, memberID) {
		return
	}
	m, err := qtx.AddGroupParticipant(r.Context(), db.AddGroupParticipantParams{
		ChatSessionID: session.ID,
		MemberType:    req.MemberType,
		MemberID:      memberID,
	})
	if err != nil {
		// ON CONFLICT DO NOTHING returns no rows for an existing member.
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusConflict, "participant already added")
			return
		}
		writeError(w, http.StatusInternalServerError, "failed to add participant")
		return
	}
	if err := tx.Commit(r.Context()); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to commit group membership")
		return
	}
	h.publishGroupUpdate(session)
	writeJSON(w, http.StatusCreated, groupMemberToResponse(m))
}

// RemoveGroupParticipant removes a member from a group chat.
func (h *Handler) RemoveGroupParticipant(w http.ResponseWriter, r *http.Request) {
	userID, ok := requireUserID(w, r)
	if !ok {
		return
	}
	workspaceID := h.resolveWorkspaceID(r)
	sessionID := chi.URLParam(r, "sessionId")
	session, ok := h.gatePublicChatSessionForUser(w, r, userID, workspaceID, sessionID)
	if !ok {
		return
	}
	if session.Kind != "group" {
		writeError(w, http.StatusBadRequest, "not a group chat")
		return
	}
	memberType := chi.URLParam(r, "memberType")
	memberID := chi.URLParam(r, "memberID")
	memberUUID, ok := parseUUIDOrBadRequest(w, memberID, "member_id")
	if !ok {
		return
	}
	if memberType != "member" && memberType != "agent" {
		writeError(w, http.StatusBadRequest, "member_type must be member or agent")
		return
	}
	if session.Status != "active" || (memberType == "agent" && memberUUID == session.AgentID) {
		writeError(w, http.StatusConflict, "group membership cannot be changed")
		return
	}
	tx, session, ok := h.lockGroupForMembership(w, r, session)
	if !ok {
		return
	}
	defer tx.Rollback(r.Context())
	if err := h.Queries.WithTx(tx).RemoveGroupParticipant(r.Context(), db.RemoveGroupParticipantParams{
		ChatSessionID: session.ID,
		MemberType:    memberType,
		MemberID:      memberUUID,
	}); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to remove participant")
		return
	}
	if err := tx.Commit(r.Context()); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to commit group membership")
		return
	}
	h.publishGroupUpdate(session)
	writeJSON(w, http.StatusOK, map[string]any{"removed": true})
}

type createGroupChatRequest struct {
	AgentID      string  `json:"agent_id"`
	Title        string  `json:"title"`
	ProjectID    *string `json:"project_id"`
	SquadID      *string `json:"squad_id"`
	Participants []struct {
		MemberType string `json:"member_type"`
		MemberID   string `json:"member_id"`
	} `json:"participants"`
}

// CreateGroupChat creates a manually-created group chat (kind='group'). Unlike a
// project's default group (ensureProjectGroupChat), it is not tied to a project
// (project_id is optional) and is not a project default (is_project_default=false),
// so it can be archived or deleted like an ordinary chat. The caller is always
// added as a member participant; any requested participants are added on top,
// deduplicated by the unique index on (chat_session_id, member_type, member_id).
func (h *Handler) CreateGroupChat(w http.ResponseWriter, r *http.Request) {
	userID, ok := requireUserID(w, r)
	if !ok {
		return
	}
	workspaceID := ctxWorkspaceID(r.Context())

	if !h.requireChatOwnerAccess(w, r, userID, workspaceID) {
		return
	}
	var req createGroupChatRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	if req.AgentID == "" {
		writeError(w, http.StatusBadRequest, "agent_id is required")
		return
	}
	agentID, ok := parseUUIDOrBadRequest(w, req.AgentID, "agent_id")
	if !ok {
		return
	}
	workspaceUUID, ok := parseUUIDOrBadRequest(w, workspaceID, "workspace id")
	if !ok {
		return
	}
	projectID := pgtype.UUID{Valid: false}
	if req.ProjectID != nil && strings.TrimSpace(*req.ProjectID) != "" {
		projectID, ok = parseUUIDOrBadRequest(w, strings.TrimSpace(*req.ProjectID), "project_id")
		if !ok {
			return
		}
	}
	squadID := pgtype.UUID{Valid: false}
	if req.SquadID != nil && strings.TrimSpace(*req.SquadID) != "" {
		squadID, ok = parseUUIDOrBadRequest(w, strings.TrimSpace(*req.SquadID), "squad_id")
		if !ok {
			return
		}
	}

	// Verify the agent exists in the workspace and is active.
	agent, err := h.Queries.GetAgentInWorkspace(r.Context(), db.GetAgentInWorkspaceParams{
		ID:          agentID,
		WorkspaceID: workspaceUUID,
	})
	if err != nil {
		writeError(w, http.StatusNotFound, "agent not found")
		return
	}
	if agent.ArchivedAt.Valid {
		writeError(w, http.StatusBadRequest, "agent is archived")
		return
	}
	if err := h.validateChatExecutionScope(r.Context(), workspaceUUID, agent.ID, projectID, squadID); err != nil {
		writeChatScopeError(w, err)
		return
	}
	if !h.requireChatProjectVisible(w, r, workspaceID, projectID, agent.ID) {
		return
	}
	// Invocation gate: starting a chat produces agent runs, so it uses the invoke
	// permission (MUL-3963), not the softer view gate.
	actorType, actorID := h.resolveActor(r, userID, workspaceID)
	if !h.canInvokeAgent(r.Context(), agent, actorType, actorID, h.invokeOriginatorFromRequest(r, actorType, actorID), workspaceID) {
		writeError(w, http.StatusForbidden, "you do not have access to this agent")
		return
	}

	// Validate participants up front so a bad member_id fails before any row is
	// written. The creator is always a member; requested participants are added on
	// top and deduped by the unique index at insert time.
	creatorID := parseUUID(userID)
	type resolvedParticipant struct {
		memberType string
		memberID   pgtype.UUID
	}
	resolved := []resolvedParticipant{{memberType: "member", memberID: creatorID}}
	scope := db.ChatSession{WorkspaceID: workspaceUUID, CreatorID: creatorID, AgentID: agentID, ProjectID: projectID, SquadID: squadID}
	for _, p := range req.Participants {
		memberID, ok := parseUUIDOrBadRequest(w, p.MemberID, "member_id")
		if !ok {
			return
		}
		if !h.allowGroupParticipant(h.Queries, w, r, scope, p.MemberType, memberID) {
			return
		}
		resolved = append(resolved, resolvedParticipant{memberType: p.MemberType, memberID: memberID})
	}

	// Create inside a tx that first takes a FOR KEY SHARE lock on the workspace
	// row so a session cannot be created into a workspace whose delete is in
	// progress (mirrors CreateChatSession; see #5219 create/delete protocol).
	tx, err := h.TxStarter.Begin(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to start transaction")
		return
	}
	defer tx.Rollback(r.Context())
	qtx := h.Queries.WithTx(tx)

	if _, err := qtx.LockWorkspaceForChatSessionCreate(r.Context(), workspaceUUID); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusNotFound, "workspace not found")
			return
		}
		writeError(w, http.StatusInternalServerError, "failed to lock workspace")
		return
	}
	if projectID.Valid {
		if _, err := qtx.LockProjectForChatSessionCreate(r.Context(), db.LockProjectForChatSessionCreateParams{
			ID:          projectID,
			WorkspaceID: workspaceUUID,
		}); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				writeError(w, http.StatusNotFound, "project not found")
				return
			}
			writeError(w, http.StatusInternalServerError, "failed to lock project")
			return
		}
	}
	if squadID.Valid {
		if _, err := qtx.GetSquadInWorkspaceForChat(r.Context(), db.GetSquadInWorkspaceForChatParams{ID: squadID, WorkspaceID: workspaceUUID}); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				writeError(w, http.StatusNotFound, "squad not found")
				return
			}
			writeError(w, http.StatusInternalServerError, "failed to load squad")
			return
		}
	}

	session, err := qtx.CreateGroupChatSession(r.Context(), db.CreateGroupChatSessionParams{
		WorkspaceID:      workspaceUUID,
		AgentID:          agentID,
		CreatorID:        creatorID,
		Title:            req.Title,
		IsAgentIntro:     false,
		IsProjectDefault: false,
		ProjectID:        projectID,
		SquadID:          squadID,
		ID:               dbid.NewV7(),
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to create group chat")
		return
	}
	// Add the creator and requested participants in the same transaction.
	// ON CONFLICT DO NOTHING dedups, so an already-present member is a no-op
	// (ErrNoRows) rather than an error.
	for _, p := range resolved {
		if _, err := qtx.AddGroupParticipant(r.Context(), db.AddGroupParticipantParams{
			ChatSessionID: session.ID,
			MemberType:    p.memberType,
			MemberID:      p.memberID,
		}); err != nil && !errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusInternalServerError, "failed to save group participants")
			return
		}
	}

	if err := tx.Commit(r.Context()); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to commit group chat create")
		return
	}

	h.publishChatCreated(session)
	writeJSON(w, http.StatusCreated, chatSessionToResponse(session))
}

// Membership changes and dispatch share the session lock, so a removal that
// commits before dispatch cannot invite a removed participant.
func (h *Handler) lockGroupForMembership(w http.ResponseWriter, r *http.Request, original db.ChatSession) (pgx.Tx, db.ChatSession, bool) {
	tx, err := h.TxStarter.Begin(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to start membership change")
		return nil, db.ChatSession{}, false
	}
	session, err := h.Queries.WithTx(tx).LockChatSessionForEnqueue(r.Context(), original.ID)
	if err != nil || session.Status != "active" || session.Kind != "group" || session.WorkspaceID != original.WorkspaceID || session.CreatorID != original.CreatorID {
		_ = tx.Rollback(r.Context())
		writeError(w, http.StatusConflict, "group membership cannot be changed")
		return nil, db.ChatSession{}, false
	}
	return tx, session, true
}

func isGroupChatManualArchive(session db.ChatSession) bool {
	return session.Kind == "group" && session.IsProjectDefault
}

func (h *Handler) publishChatCreated(session db.ChatSession) {
	id, ws, user := uuidToString(session.ID), uuidToString(session.WorkspaceID), uuidToString(session.CreatorID)
	h.publishChat(protocol.EventChatSessionCreated, ws, "member", user, id, protocol.ChatSessionCreatedPayload{
		WorkspaceID: ws, ChatSessionID: id, AgentID: uuidToString(session.AgentID), CreatorID: user, Title: session.Title,
	})
}

func (h *Handler) publishGroupUpdate(session db.ChatSession) {
	id := uuidToString(session.ID)
	h.publishChat(protocol.EventChatSessionUpdated, uuidToString(session.WorkspaceID), "member", uuidToString(session.CreatorID), id, protocol.ChatSessionUpdatedPayload{
		ChatSessionID: id, Title: session.Title, Status: &session.Status, UpdatedAt: timestampToString(session.UpdatedAt),
	})
}

type projectGroupChange struct {
	session   db.ChatSession
	created   bool
	cancelled []db.AgentTaskQueue
}

// The project insert or update already holds the project row lock. Initialize
// the session, both participants and its final status in that same transaction.
func syncProjectGroup(ctx context.Context, q *db.Queries, project db.Project, creator pgtype.UUID) (change projectGroupChange, err error) {
	terminal := project.Status == "completed" || project.Status == "cancelled"
	session, err := q.GetProjectDefaultGroup(ctx, project.ID)
	if errors.Is(err, pgx.ErrNoRows) {
		if !project.LeadType.Valid || project.LeadType.String != "agent" || !project.LeadID.Valid {
			return change, nil
		}
		// Lead type and ID can arrive in separate partial edits. Never create
		// an agent session from a previous member ID or another workspace.
		lead, err := q.GetAgentInWorkspace(ctx, db.GetAgentInWorkspaceParams{ID: project.LeadID, WorkspaceID: project.WorkspaceID})
		if errors.Is(err, pgx.ErrNoRows) || (err == nil && lead.ArchivedAt.Valid) {
			return change, nil
		}
		if err != nil {
			return change, err
		}
		if !creator.Valid {
			return change, errors.New("missing project group owner")
		}
		session, err = q.CreateGroupChatSession(ctx, db.CreateGroupChatSessionParams{
			ID: dbid.NewV7(), WorkspaceID: project.WorkspaceID, AgentID: project.LeadID, CreatorID: creator,
			ProjectID: project.ID, Title: "Group", IsProjectDefault: true,
		})
		if err != nil {
			return change, err
		}
		for _, participant := range []db.AddGroupParticipantParams{
			{ChatSessionID: session.ID, MemberType: "member", MemberID: creator},
			{ChatSessionID: session.ID, MemberType: "agent", MemberID: project.LeadID},
		} {
			if _, err = q.AddGroupParticipant(ctx, participant); err != nil {
				return change, err
			}
		}
		change.created = true
		change.session = session
	} else if err != nil {
		return change, err
	}
	if (session.Status == "archived") == terminal {
		return change, nil
	}
	change.session, err = q.SetChatSessionArchived(ctx, db.SetChatSessionArchivedParams{ID: session.ID, Archived: terminal})
	if err != nil || !terminal {
		return change, err
	}
	return settleArchivedProjectGroup(ctx, q, change)
}

func settleArchivedProjectGroup(ctx context.Context, q *db.Queries, change projectGroupChange) (projectGroupChange, error) {
	session := change.session
	if err := q.CancelHumanRequestsByChat(ctx, db.CancelHumanRequestsByChatParams{WorkspaceID: session.WorkspaceID, ChatSessionID: session.ID}); err != nil {
		return change, err
	}
	var err error
	change.cancelled, err = q.CancelAgentTasksByChatSession(ctx, session.ID)
	if err != nil {
		return change, err
	}
	return change, service.SettleTerminalTaskState(ctx, q, change.cancelled...)
}

func (h *Handler) publishProjectGroup(ctx context.Context, change projectGroupChange) {
	if !change.session.ID.Valid {
		return
	}
	if change.created {
		h.publishChatCreated(change.session)
	}
	if !change.created || change.session.Status == "archived" {
		h.publishGroupUpdate(change.session)
	}
	if change.session.Status == "archived" {
		h.TaskService.BroadcastCancelledTasks(ctx, uuidToString(change.session.WorkspaceID), change.cancelled, nil)
		h.chatWakeups().EndForArchivedSession(ctx, change.session.ID)
	}
}

// Retire defaults and their outstanding work while the project is still
// locked. Independent chats keep their history and their archive state.
func detachDeletedProjectChats(ctx context.Context, q *db.Queries, project db.Project) ([]db.ChatSession, []projectGroupChange, error) {
	groups, err := q.RetireProjectDefaultGroups(ctx, db.RetireProjectDefaultGroupsParams{
		WorkspaceID: project.WorkspaceID, ProjectID: project.ID,
	})
	if err != nil {
		return nil, nil, err
	}
	changes := make([]projectGroupChange, 0, len(groups))
	for _, session := range groups {
		change, err := settleArchivedProjectGroup(ctx, q, projectGroupChange{session: session})
		if err != nil {
			return nil, nil, err
		}
		changes = append(changes, change)
	}
	chats, err := q.ClearChatSessionProjectByProject(ctx, db.ClearChatSessionProjectByProjectParams{
		WorkspaceID: project.WorkspaceID, ProjectID: project.ID,
	})
	if err != nil {
		return nil, nil, err
	}
	if err = q.DeleteProjectAgentBindings(ctx, project.ID); err != nil {
		return nil, nil, err
	}
	if err = q.DeleteProjectSquadBindings(ctx, project.ID); err != nil {
		return nil, nil, err
	}
	return chats, changes, nil
}

func (h *Handler) publishDetachedProjectChats(ctx context.Context, chats []db.ChatSession, groups []projectGroupChange) {
	for _, session := range chats {
		id := uuidToString(session.ID)
		project, selected, squad := uuidToPtr(session.ProjectID), uuidToPtr(session.SelectedProjectID), uuidToPtr(session.SquadID)
		h.publishChat(protocol.EventChatSessionUpdated, uuidToString(session.WorkspaceID), "member", uuidToString(session.CreatorID), id, protocol.ChatSessionUpdatedPayload{
			ChatSessionID: id, Title: session.Title, Status: &session.Status, UpdatedAt: timestampToString(session.UpdatedAt),
			ProjectID: &project, SelectedProjectID: &selected, SquadID: &squad, IsProjectDefault: &session.IsProjectDefault,
		})
	}
	for _, change := range groups {
		h.TaskService.BroadcastCancelledTasks(ctx, uuidToString(change.session.WorkspaceID), change.cancelled)
		h.chatWakeups().EndForArchivedSession(ctx, change.session.ID)
	}
}
