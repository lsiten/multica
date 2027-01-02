package handler

import (
	"context"
	"encoding/json"

	"github.com/multica-ai/multica/server/internal/mirror"
	"github.com/multica-ai/multica/server/internal/projectaccess"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

func (h *Handler) validateTaskMirrorAccess(ctx context.Context, member db.Member, runtime db.AgentRuntime, record mirror.ViewerGrantRecord) error {
	if record.Grant.Source.Kind == protocol.MirrorSourceWindow {
		return mirror.ErrSessionIdentityMismatch
	}
	taskID, err := util.ParseUUID(record.TaskID)
	if err != nil {
		return mirror.ErrSessionIdentityMismatch
	}
	task, err := h.Queries.GetAgentTask(ctx, taskID)
	if err != nil || task.RuntimeID != runtime.ID || task.Status != "running" {
		return mirror.ErrSessionIdentityMismatch
	}
	var binding protocol.MirrorChatTaskContext
	if json.Unmarshal(task.Context, &binding) != nil || binding.Validate() != nil ||
		binding.Source.Resource.WorkspaceID != record.Grant.WorkspaceID || binding.Source.Resource.RuntimeID != record.Grant.RuntimeID ||
		binding.Source.Source != record.Grant.Source || binding.Source.Generation != record.Grant.SourceGeneration ||
		binding.Source.NativeEpoch != record.Grant.NativeEpoch {
		return mirror.ErrSessionIdentityMismatch
	}
	scope, err := h.TaskService.ResolveTaskScopeChecked(ctx, task)
	if err != nil || scope.WorkspaceID != record.Grant.WorkspaceID || (scope.ChatSessionOwnerID != "" && scope.ChatSessionOwnerID != record.Grant.UserID) {
		return mirror.ErrSessionIdentityMismatch
	}
	hidden, err := projectaccess.ForMember(ctx, h.Queries, member)
	if err != nil {
		return err
	}
	projects, err := projectaccess.TaskProjects(ctx, h.Queries, task)
	if err != nil {
		return err
	}
	if !hidden.CanSeeProjects(projects) {
		return mirror.ErrSessionIdentityMismatch
	}
	return nil
}
