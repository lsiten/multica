package handler

import (
	"context"
	"encoding/json"
	"strings"

	"github.com/go-chi/chi/v5"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

func (h *Handler) MountTestDeviceRoutes(router chi.Router) {
	router.Route("/api/test-devices", func(r chi.Router) {
		r.Use(RequireHumanActor)
		r.Get("/", h.ListTestDevices)
		r.Post("/discover/{runtimeId}", h.DiscoverTestDevices)
		r.Put("/{deviceId}", h.UpdateTestDevicePolicy)
	})
}

func (h *Handler) saveTestDevicePolicy(ctx context.Context, device db.WorkspaceTestDevice, input workspaceTestDevicePolicyRequest) error {
	policy, err := json.Marshal(input.Policy)
	if err != nil {
		return err
	}
	tx, err := h.TxStarter.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	q := h.Queries.WithTx(tx)
	if _, err := q.SetWorkspaceTestDevicePolicy(ctx, db.SetWorkspaceTestDevicePolicyParams{
		WorkspaceID: device.WorkspaceID, ID: device.ID, DisplayName: strings.TrimSpace(input.Name),
		ExpectedRevision: input.ExpectedRevision, Registered: input.Registered, Policy: policy,
	}); err != nil {
		return err
	}
	// The revision fences new claims. An admitted action keeps the device reserved until it drains.
	if err := q.RevokeUnclaimedWorkspaceTestDeviceLease(ctx, db.RevokeUnclaimedWorkspaceTestDeviceLeaseParams{
		WorkspaceID: device.WorkspaceID, DeviceID: device.ID,
	}); err != nil {
		return err
	}
	return tx.Commit(ctx)
}
