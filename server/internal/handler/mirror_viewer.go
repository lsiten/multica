package handler

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/multica-ai/multica/server/internal/daemonws"
	"github.com/multica-ai/multica/server/internal/mirror"
	"github.com/multica-ai/multica/server/internal/util"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

// HandleDaemonMirrorViewer records the shared-source viewing transition.
func (h *Handler) HandleDaemonMirrorViewer(ctx context.Context, identity daemonws.ClientIdentity, payload protocol.MirrorViewerPayload) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if identity.DaemonID == "" || payload.DaemonID != identity.DaemonID ||
		!identity.AllowsWorkspace(payload.WorkspaceID) ||
		(len(identity.RuntimeIDs) > 0 && !mirrorContainsString(identity.RuntimeIDs, payload.RuntimeID)) {
		return mirror.ErrSessionIdentityMismatch
	}

	runtimeUUID, err := util.ParseUUID(payload.RuntimeID)
	if err != nil {
		return err
	}
	workspaceUUID, err := util.ParseUUID(payload.WorkspaceID)
	if err != nil {
		return err
	}
	rt, err := h.Queries.GetAgentRuntimeForWorkspace(ctx, db.GetAgentRuntimeForWorkspaceParams{
		ID:          runtimeUUID,
		WorkspaceID: workspaceUUID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("load runtime for mirror viewer event: %w", err)
	}
	if !rt.DaemonID.Valid || rt.DaemonID.String != payload.DaemonID || !rt.OwnerID.Valid {
		return mirror.ErrSessionIdentityMismatch
	}

	if !payload.Active && strings.TrimSpace(payload.ViewerID) != "" && h.MirrorSessions != nil {
		if _, err := h.MirrorSessions.CloseViewer(ctx, payload.DaemonID, payload.RuntimeID, payload.ViewerID); err != nil {
			slog.Warn("close mirror signaling session after viewer departure failed",
				"runtime_id", payload.RuntimeID,
				"viewer_id", payload.ViewerID,
				"error", err,
			)
		}
	}
	h.MirrorGrants.SetActive(payload.DaemonID, payload.RuntimeID, payload.ViewerID, payload.Active)
	if !payload.Active {
		for _, record := range h.MirrorGrants.Records() {
			if record.DaemonID == payload.DaemonID && record.Grant.RuntimeID == payload.RuntimeID && record.Grant.ViewerID == payload.ViewerID {
				h.revokeViewerGrant(record)
			}
		}
	}
	changed := h.MirrorViewers.SetViewerActiveIf(payload.RuntimeID, payload.ViewerID, payload.Active, func() bool {
		return h.DaemonHub != nil && h.DaemonHub.RuntimeConnectionCount(payload.RuntimeID) > 0
	})
	if !changed {
		return nil
	}
	h.recordMirrorEvent(ctx, rt.WorkspaceID, rt.ID, mirrorRuntimeNoticeName(rt),
		viewerEventName(payload.Active), "", strings.TrimSpace(payload.ViewerID))
	return nil
}

func viewerEventName(active bool) string {
	if active {
		return mirrorEventViewerStarted
	}
	return mirrorEventViewerStopped
}

// HandleDaemonMirrorDisconnect closes active viewer state only when no other
// authenticated connection still serves the runtime.
func (h *Handler) HandleDaemonMirrorDisconnect(ctx context.Context, identity daemonws.ClientIdentity) {
	if h.DaemonHub == nil || identity.DaemonID == "" {
		return
	}
	if h.MirrorSessions != nil {
		if _, err := h.MirrorSessions.CloseForDaemon(
			ctx,
			identity.DaemonID,
			identity.RuntimeIDs,
			func(runtimeID string) bool {
				return h.DaemonHub.RuntimeConnectionCount(runtimeID) == 0
			},
		); err != nil {
			slog.Warn("close mirror signaling sessions after daemon disconnect failed",
				"daemon_id", identity.DaemonID,
				"error", err,
			)
		}
	}
	isolatedRuntimeIDs := make([]string, 0, len(identity.RuntimeIDs))
	for _, runtimeID := range identity.RuntimeIDs {
		if h.DaemonHub.RuntimeConnectionCount(runtimeID) == 0 {
			isolatedRuntimeIDs = append(isolatedRuntimeIDs, runtimeID)
		}
	}
	if h.MirrorViewers != nil {
		activeRuntimeIDs := h.MirrorViewers.ResetIf(isolatedRuntimeIDs, nil)
		for _, runtimeID := range activeRuntimeIDs {
			runtimeUUID, err := util.ParseUUID(runtimeID)
			if err != nil {
				continue
			}
			rt, err := h.Queries.GetAgentRuntime(ctx, runtimeUUID)
			if errors.Is(err, pgx.ErrNoRows) {
				continue
			}
			if err != nil {
				slog.Warn("load runtime after mirror daemon disconnect failed", "runtime_id", runtimeID, "error", err)
				continue
			}
			if !rt.DaemonID.Valid || rt.DaemonID.String != identity.DaemonID || !rt.OwnerID.Valid {
				continue
			}
			h.recordMirrorEvent(ctx, rt.WorkspaceID, rt.ID, mirrorRuntimeNoticeName(rt),
				mirrorEventViewerStopped, "", "")
		}
	}
}

func mirrorRuntimeNoticeName(rt db.AgentRuntime) string {
	if customName := strings.TrimSpace(rt.CustomName.String); rt.CustomName.Valid && customName != "" {
		return customName
	}
	return rt.Name
}
