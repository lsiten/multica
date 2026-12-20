package service

import (
	"context"
	"encoding/json"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/dbid"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

const (
	// An in-progress turn precedes even a user-prioritized follow-up (4).
	groupContinuationPriority      = 5
	maxGroupCollaborationTextBytes = 24 * 1024
	maxGroupReportsBytes           = 4 * maxGroupCollaborationTextBytes
	groupTruncated                 = "\n[truncated]"
)

// A continuation reads the original turn. It never owns a draft to return
// or a user message to remove, including on retries of the same stage.
func IsGroupContinuation(task db.AgentTaskQueue) bool {
	if !task.ChatSessionID.Valid || len(task.Context) == 0 {
		return false
	}
	var envelope struct {
		Group struct {
			Phase string `json:"phase"`
		} `json:"group_collaboration"`
	}
	if err := json.Unmarshal(task.Context, &envelope); err != nil {
		return task.ChatInputTaskID.Valid && task.ChatInputTaskID != task.ID
	}
	return IsGroupContinuationPhase(envelope.Group.Phase)
}

func IsGroupContinuationPhase(phase string) bool {
	return phase == "specialist" || phase == "synthesis"
}

func truncateGroupCollaborationText(value string) string {
	return truncateGroupText(strings.TrimSpace(value), maxGroupCollaborationTextBytes)
}

func truncateGroupText(value string, limit int) string {
	if len(value) <= limit {
		return value
	}
	for limit > 0 && !utf8.RuneStart(value[limit]) {
		limit--
	}
	return value[:limit] + groupTruncated
}

// Divide the remaining space across reports, so long early contributions
// cannot silently crowd out the last specialists.
func groupReports(reports []db.ChatMessage, total int32, missingAll bool) string {
	if missingAll {
		return "No invited specialist was available. State this limitation and complete what you can yourself.\n"
	}
	if len(reports) == 0 && total > 0 {
		return "The specialists did not return a report. State that no reports were received and summarize only what you can verify.\n"
	}
	var result strings.Builder
	if int32(len(reports)) < total {
		result.WriteString("Some specialists did not return a report. Note the missing contributions and summarize only verified results.\n")
	}
	const heading = "Specialist report:\n"
	for i, report := range reports {
		available := (maxGroupReportsBytes - result.Len()) / (len(reports) - i)
		limit := min(available-len(heading)-2-len(groupTruncated), maxGroupCollaborationTextBytes)
		if limit <= 0 {
			break
		}
		if result.Len() > 0 {
			result.WriteString("\n\n")
		}
		result.WriteString(heading)
		result.WriteString(truncateGroupText(strings.TrimSpace(report.Content), limit))
	}
	return result.String()
}

// Freeze invitations at send time. Planning and synthesis consume one share
// each. A positive limit must never round to zero (unlimited on the daemon).
func prepareGroupPlan(fields map[string]any, session db.ChatSession, participants []db.ChatParticipant, policy *ChatAutonomyPolicy) {
	members := make([]string, 0, len(participants))
	for _, p := range participants {
		if p.MemberType == "agent" && p.MemberID != session.AgentID {
			members = append(members, util.UUIDToString(p.MemberID))
		}
	}
	phase := "lead_plan"
	if len(members) == 0 {
		phase = "solo"
	} else if policy != nil && policy.Mode == "autonomous" {
		share, ok := groupTaskShare(*policy, len(members)+2)
		if !ok {
			phase = "solo"
		} else {
			fields["autonomy_policy"] = share
		}
	}
	fields["group_collaboration"] = map[string]any{"phase": phase, "lead_agent_id": util.UUIDToString(session.AgentID), "chat_session_id": util.UUIDToString(session.ID), "agent_ids": members}
}

func groupTaskShare(policy ChatAutonomyPolicy, count int) (ChatAutonomyPolicy, bool) {
	if count <= 0 || (policy.MaxDurationSeconds > 0 && policy.MaxDurationSeconds < count) ||
		(policy.MaxCostUSDTicks > 0 && policy.MaxCostUSDTicks < int64(count)) ||
		(policy.MaxTokenCount > 0 && policy.MaxTokenCount < int64(count)) {
		return policy, false
	}
	policy.MaxDurationSeconds /= count
	policy.MaxTokenCount /= int64(count)
	policy.MaxCostUSDTicks /= int64(count)
	return policy, true
}

func groupTaskContext(source db.AgentTaskQueue, stage map[string]string) ([]byte, error) {
	var inherited map[string]json.RawMessage
	if err := json.Unmarshal(source.Context, &inherited); err != nil {
		return nil, err
	}
	fields := map[string]any{"group_collaboration": stage}
	for _, key := range []string{"autonomy_policy", "workspace_jev"} {
		if raw, ok := inherited[key]; ok {
			fields[key] = raw
		}
	}
	if original, ok := inherited["group_stage_policy"]; ok {
		fields["autonomy_policy"] = original
	}
	return json.Marshal(fields)
}

func activeGroupTurn(chat db.ChatSession, task db.AgentTaskQueue, lead pgtype.UUID) bool {
	return chat.ID == task.ChatSessionID && chat.Kind == "group" && chat.Status == "active" && chat.AgentID == lead &&
		ChatTaskExecutionScopeMatches(task, chat, true)
}

// enqueueGroupParticipantTasks fans a group turn out to every agent participant
// except the session's lead. It is deliberately best-effort: an unavailable
// specialist must not make the human's lead turn fail, and the lead can still
// report the missing specialist in the shared room.
func (s *TaskService) enqueueGroupParticipantTasks(ctx context.Context, session db.ChatSession, origin db.AgentTaskQueue, leadPlan string, invited map[string]bool) error {
	initiatorUserID, inputTaskID := origin.InitiatorUserID, origin.ChatInputTaskID
	participants, err := s.Queries.ListGroupParticipants(ctx, session.ID)
	if err != nil {
		return err
	}
	type prepared struct {
		agent db.Agent
		prep  PreparedChatTaskEnqueue
	}
	preparedAgents := make([]prepared, 0, len(participants))
	for _, participant := range participants {
		if participant.MemberType != "agent" || participant.MemberID == session.AgentID ||
			(invited != nil && !invited[util.UUIDToString(participant.MemberID)]) ||
			(origin.CreatedAt.Valid && participant.JoinedAt.Time.After(origin.CreatedAt.Time)) {
			continue
		}
		agent, loadErr := ResolveGroupChatAgent(ctx, s.Queries, session, participant.MemberID, initiatorUserID)
		if loadErr != nil || !agent.RuntimeID.Valid {
			continue
		}
		preparedTask, prepareErr := s.PrepareChatTaskEnqueue(ctx, agent.ID, initiatorUserID)
		if prepareErr != nil {
			continue
		}
		preparedAgents = append(preparedAgents, prepared{agent: agent, prep: preparedTask})
	}

	// The immutable plan is identical for all members. Prepare it once,
	// before taking the session lock.
	contextPayload, err := groupTaskContext(origin, map[string]string{
		"phase": "specialist", "lead_agent_id": util.UUIDToString(session.AgentID), "chat_session_id": util.UUIDToString(session.ID),
		"lead_plan": truncateGroupCollaborationText(leadPlan),
	})
	if err != nil {
		return err
	}
	tasks := make([]db.AgentTaskQueue, 0, len(preparedAgents))
	admitted := false
	if err := s.runInTx(ctx, func(qtx *db.Queries) error {
		current, err := qtx.LockChatSessionForEnqueue(ctx, session.ID)
		if err != nil {
			return err
		}
		if !activeGroupTurn(current, origin, session.AgentID) || current.ProjectID != session.ProjectID || current.SquadID != session.SquadID {
			return ErrChatTaskScopeChanged
		}
		persisted, err := qtx.GetAgentTask(ctx, origin.ID)
		if err != nil {
			return err
		}
		if persisted.Status != "completed" || persisted.ChatInputTaskID != inputTaskID || persisted.AgentID != session.AgentID || !activeGroupTurn(current, persisted, session.AgentID) {
			return ErrChatTaskScopeChanged
		}
		if persisted.RuntimeID.Valid {
			lead, err := ResolveGroupChatAgent(ctx, qtx, current, current.AgentID, initiatorUserID)
			if err != nil {
				return err
			}
			if lead.RuntimeID != persisted.RuntimeID {
				return ErrChatTaskScopeChanged
			}
		}
		counts, err := qtx.GetGroupCollaborationTaskCounts(ctx, db.GetGroupCollaborationTaskCountsParams{ChatSessionID: session.ID, ChatInputTaskID: inputTaskID})
		if err != nil || counts.SpecialistTotal != 0 || counts.SynthesisTotal != 0 {
			return err
		}
		admitted = true
		members, err := qtx.ListGroupParticipants(ctx, session.ID)
		if err != nil {
			return err
		}
		eligible := make(map[pgtype.UUID]bool, len(members))
		for _, m := range members {
			if m.MemberType == "agent" && (!origin.CreatedAt.Valid || !m.JoinedAt.Time.After(origin.CreatedAt.Time)) {
				eligible[m.MemberID] = true
			}
		}
		for _, item := range preparedAgents {
			if !eligible[item.agent.ID] {
				continue
			}
			agent, err := ResolveGroupChatAgent(ctx, qtx, current, item.agent.ID, initiatorUserID)
			if err != nil || agent.RuntimeID != item.agent.RuntimeID {
				continue
			}
			task, createErr := qtx.CreateChatTask(ctx, db.CreateChatTaskParams{
				ID:                   dbid.NewV7(),
				AgentID:              item.agent.ID,
				RuntimeID:            item.agent.RuntimeID,
				Priority:             groupContinuationPriority,
				ChatSessionID:        session.ID,
				InitiatorUserID:      initiatorUserID,
				OriginatorUserID:     initiatorUserID,
				AccountableUserID:    item.prep.accountableUser,
				Context:              contextPayload,
				RuntimeMcpOverlay:    item.prep.runtimeOverlay.Overlay,
				RuntimeConnectedApps: item.prep.runtimeOverlay.ConnectedApps,
				OriginatorSource:     item.prep.attrSource,
				TriggerEvidenceKind:  item.prep.attrEvidenceKind,
			})
			if createErr != nil {
				return createErr
			}
			task, createErr = qtx.SetChatTaskInputOwner(ctx, db.SetChatTaskInputOwnerParams{ID: task.ID, ChatInputTaskID: inputTaskID})
			if createErr != nil {
				return createErr
			}
			tasks = append(tasks, task)
		}
		return nil
	}); err != nil {
		return err
	}
	if !admitted {
		return nil
	}
	if len(tasks) == 0 {
		return s.enqueueGroupLeadSynthesis(ctx, origin, session.AgentID, true)
	}
	for _, task := range tasks {
		s.broadcastTaskEvent(ctx, protocol.EventTaskQueued, task)
		s.NotifyTaskEnqueued(ctx, task)
	}
	return nil
}

// maybeAdvanceGroupCollaboration is the durable group coordinator. The lead
// gets the first turn to publish a plan, then specialists run against the same
// immutable user-input batch. Once every specialist is terminal, exactly one
// synthesis task is queued for the lead so the final answer is delivered by
// the manager in the shared room.
func (s *TaskService) maybeAdvanceGroupCollaboration(ctx context.Context, task db.AgentTaskQueue) error {
	if !task.ChatSessionID.Valid || !task.ChatInputTaskID.Valid || len(task.Context) == 0 {
		return nil
	}
	var envelope map[string]any
	if err := json.Unmarshal(task.Context, &envelope); err != nil {
		return nil
	}
	group, ok := envelope["group_collaboration"].(map[string]any)
	if !ok {
		return nil
	}
	phase, _ := group["phase"].(string)
	switch phase {
	case "lead_plan":
		if task.Status != "completed" {
			return nil
		}
		var invited map[string]bool
		if agentIDs, exists := group["agent_ids"]; exists {
			invited = map[string]bool{}
			ids, ok := agentIDs.([]any)
			if !ok {
				return nil
			}
			for _, value := range ids {
				if id, ok := value.(string); ok {
					invited[id] = true
				}
			}
		}
		session, err := s.Queries.GetChatSession(ctx, task.ChatSessionID)
		if err != nil || !activeGroupTurn(session, task, task.AgentID) {
			return err
		}
		message, err := s.Queries.GetChatMessageByTaskAssistant(ctx, task.ID)
		// The completion transaction also records no-response and file-only
		// outcomes. Neither gives a specialist an assignment to execute.
		if err != nil || message.ChatSessionID != session.ID || message.TaskID != task.ID ||
			message.MessageKind != protocol.ChatMessageKindMessage || message.FailureReason.Valid || strings.TrimSpace(message.Content) == "" {
			return err
		}
		return s.enqueueGroupParticipantTasks(ctx, session, task, message.Content, invited)
	case "specialist":
		if task.Status != "completed" && task.Status != "failed" && task.Status != "cancelled" {
			return nil
		}
		leadAgentID, _ := group["lead_agent_id"].(string)
		leadUUID, parseErr := util.ParseUUID(leadAgentID)
		if parseErr == nil {
			return s.enqueueGroupLeadSynthesis(ctx, task, leadUUID, false)
		}
	}
	return nil
}

func (s *TaskService) enqueueGroupLeadSynthesis(ctx context.Context, specialist db.AgentTaskQueue, leadAgentID pgtype.UUID, missingAll bool) error {
	prepared, err := s.PrepareChatTaskEnqueue(ctx, leadAgentID, specialist.InitiatorUserID)
	if err != nil || s.TxStarter == nil {
		return err
	}
	var synthesis db.AgentTaskQueue
	if err := s.runInTx(ctx, func(qtx *db.Queries) error {
		current, err := qtx.LockChatSessionForEnqueue(ctx, specialist.ChatSessionID)
		if err != nil {
			return err
		}
		if !activeGroupTurn(current, specialist, leadAgentID) {
			return ErrChatTaskScopeChanged
		}
		counts, err := qtx.GetGroupCollaborationTaskCounts(ctx, db.GetGroupCollaborationTaskCountsParams{
			ChatSessionID:   specialist.ChatSessionID,
			ChatInputTaskID: specialist.ChatInputTaskID,
		})
		if err != nil || (counts.SpecialistTotal == 0) != missingAll || counts.SpecialistActive > 0 || counts.SynthesisTotal > 0 {
			return err
		}
		if _, err = ResolveGroupChatAgent(ctx, qtx, current, leadAgentID, specialist.InitiatorUserID); err != nil {
			return err
		}
		lead, err := qtx.GetAgentForClaimUpdate(ctx, leadAgentID)
		if err != nil || !lead.RuntimeID.Valid || lead.ArchivedAt.Valid {
			return err
		}
		reports, err := qtx.ListGroupCollaborationSpecialistMessages(ctx, db.ListGroupCollaborationSpecialistMessagesParams{
			ChatSessionID:   specialist.ChatSessionID,
			ChatInputTaskID: specialist.ChatInputTaskID,
		})
		if err != nil {
			return err
		}
		payload, err := groupTaskContext(specialist, map[string]string{
			"phase": "synthesis", "lead_agent_id": util.UUIDToString(lead.ID),
			"chat_session_id": util.UUIDToString(specialist.ChatSessionID), "reports": groupReports(reports, max(counts.SpecialistTotal, counts.InvitedTotal), missingAll),
		})
		if err != nil {
			return err
		}
		synthesis, err = qtx.CreateChatTask(ctx, db.CreateChatTaskParams{
			ID: dbid.NewV7(), AgentID: lead.ID, RuntimeID: lead.RuntimeID, Priority: groupContinuationPriority,
			ChatSessionID: specialist.ChatSessionID, InitiatorUserID: specialist.InitiatorUserID,
			OriginatorUserID: specialist.OriginatorUserID, AccountableUserID: prepared.accountableUser,
			Context: payload, RuntimeMcpOverlay: prepared.runtimeOverlay.Overlay,
			RuntimeConnectedApps: prepared.runtimeOverlay.ConnectedApps, OriginatorSource: prepared.attrSource,
			TriggerEvidenceKind: prepared.attrEvidenceKind, TriggerEvidenceRefID: specialist.ChatSessionID,
		})
		if err != nil {
			return err
		}
		synthesis, err = qtx.SetChatTaskInputOwner(ctx, db.SetChatTaskInputOwnerParams{ID: synthesis.ID, ChatInputTaskID: specialist.ChatInputTaskID})
		return err
	}); err != nil || !synthesis.ID.Valid {
		return err
	}
	s.broadcastTaskEvent(ctx, protocol.EventTaskQueued, synthesis)
	s.NotifyTaskEnqueued(ctx, synthesis)
	return nil
}
