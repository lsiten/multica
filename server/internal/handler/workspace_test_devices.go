package handler

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	obsmetrics "github.com/multica-ai/multica/server/internal/metrics"
	"github.com/multica-ai/multica/server/internal/sandboxtest/devicepolicy"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

const testDeviceObservationWindow = 2 * time.Minute

type workspaceTestDeviceResponse struct {
	ID             pgtype.UUID          `json:"id"`
	RuntimeID      pgtype.UUID          `json:"runtime_id"`
	RuntimeName    string               `json:"runtime_name"`
	Platform       string               `json:"platform"`
	Kind           string               `json:"kind"`
	Name           string               `json:"name"`
	Presence       string               `json:"presence"`
	LastObservedAt pgtype.Timestamptz   `json:"last_observed_at"`
	LastOnlineAt   pgtype.Timestamptz   `json:"last_online_at"`
	Registered     bool                 `json:"registered"`
	Busy           bool                 `json:"busy"`
	DriverReady    bool                 `json:"driver_ready"`
	CanManage      bool                 `json:"can_manage"`
	PolicyRevision int64                `json:"policy_revision"`
	Policy         *devicepolicy.Policy `json:"policy,omitempty"`
}

type workspaceTestDevicePolicyRequest struct {
	Name             string              `json:"name"`
	Registered       bool                `json:"registered"`
	ExpectedRevision int64               `json:"expected_revision"`
	Policy           devicepolicy.Policy `json:"policy"`
}

func (h *Handler) ListTestDevices(w http.ResponseWriter, r *http.Request) {
	workspaceID := ctxWorkspaceID(r.Context())
	member, ok := h.requireWorkspaceMember(w, r, workspaceID, "workspace not found")
	if !ok {
		return
	}
	ctx := r.Context()
	workspace := parseUUID(workspaceID)
	runtimes, err := h.Queries.ListVisibleAgentRuntimes(ctx, db.ListVisibleAgentRuntimesParams{WorkspaceID: workspace, OwnerID: member.UserID})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to list test runtimes")
		return
	}
	visible := make(map[pgtype.UUID]db.AgentRuntime, len(runtimes))
	for _, rt := range runtimes {
		if h.canUseRuntimeForAgent(r, member, rt) {
			visible[rt.ID] = rt
		}
	}
	rows, err := h.Queries.ListWorkspaceTestDevices(ctx, workspace)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to list test devices")
		return
	}
	devices := make([]workspaceTestDeviceResponse, 0, len(rows))
	freshAfter := time.Now().Add(-testDeviceObservationWindow)
	for _, row := range rows {
		rt, ok := visible[row.RuntimeID]
		if !ok {
			continue
		}
		canManage := rt.OwnerID == member.UserID
		if !canManage && !row.RegisteredAt.Valid {
			continue
		}
		presence := row.Presence
		if rt.Status != "online" {
			presence = "runtime_offline"
		} else if row.LastObservedAt.Time.Before(freshAfter) {
			presence = "unknown"
		}
		device := workspaceTestDeviceResponse{
			ID: row.ID, RuntimeID: row.RuntimeID, RuntimeName: rt.Name, Platform: row.Platform, Kind: row.Kind,
			Name: row.Name, Presence: presence, LastObservedAt: row.LastObservedAt, LastOnlineAt: row.LastOnlineAt,
			Registered: row.RegisteredAt.Valid, Busy: row.LeasedTaskID.Valid, CanManage: canManage, PolicyRevision: row.PolicyRevision, DriverReady: row.DriverReady,
		}
		if row.DisplayName != "" {
			device.Name = row.DisplayName
		}
		if canManage {
			var policy devicepolicy.Policy
			if err := json.Unmarshal(row.Policy, &policy); err == nil && policy.Validate() == nil {
				device.Policy = &policy
			}
		}
		devices = append(devices, device)
	}
	writeJSON(w, http.StatusOK, devices)
}

func (h *Handler) DiscoverTestDevices(w http.ResponseWriter, r *http.Request) {
	rt, member, ok := h.requireRuntimeReadAccess(w, r, obsmetrics.RuntimeLookupSourceRuntimeAPI, chi.URLParam(r, "runtimeId"))
	if !ok {
		return
	}
	if uuidToString(rt.WorkspaceID) != ctxWorkspaceID(r.Context()) {
		writeError(w, http.StatusNotFound, "runtime not found in selected workspace")
		return
	}
	if rt.OwnerID != member.UserID {
		writeError(w, http.StatusForbidden, "runtime owner required to discover test devices")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 35*time.Second)
	defer cancel()
	observed := time.Now()
	exchange, err := h.enqueueLocalReview(ctx, protocol.LocalReviewCommand{
		WorkspaceID: uuidToString(rt.WorkspaceID), RuntimeID: uuidToString(rt.ID), ActorID: uuidToString(rt.OwnerID),
		Action: "environment", Environment: &protocol.EnvironmentCommand{Action: "test_device_discover"},
	})
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "runtime relay busy")
		return
	}
	result, err := h.localReviewRelay.wait(ctx, exchange)
	if err != nil {
		writeError(w, http.StatusGatewayTimeout, "runtime did not respond to device discovery")
		return
	}
	var discovery protocol.TestDeviceDiscovery
	if result.Error != "" || json.Unmarshal(result.Page, &discovery) != nil || discovery.Validate() != nil {
		writeError(w, http.StatusBadGateway, "runtime could not discover test devices")
		return
	}
	if err := h.recordTestDeviceDiscovery(ctx, rt, discovery, observed); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to store discovered test devices")
		return
	}
	h.ListTestDevices(w, r)
}

func (h *Handler) recordTestDeviceDiscovery(ctx context.Context, runtime db.AgentRuntime, discovery protocol.TestDeviceDiscovery, observed time.Time) error {
	tx, err := h.TxStarter.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	q := h.Queries.WithTx(tx)
	stamp := pgtype.Timestamptz{Time: observed, Valid: true}
	seen := make([]string, 0, len(discovery.Devices))
	slices.SortFunc(discovery.Devices, func(a, b protocol.TestDeviceObservation) int { return strings.Compare(a.Fingerprint, b.Fingerprint) })
	for _, device := range discovery.Devices {
		if err := q.UpsertWorkspaceTestDeviceObservation(ctx, db.UpsertWorkspaceTestDeviceObservationParams{
			ID: pgtype.UUID{Bytes: uuid.New(), Valid: true}, WorkspaceID: runtime.WorkspaceID, RuntimeID: runtime.ID,
			Fingerprint: device.Fingerprint, Backend: string(device.Backend), Platform: device.Platform,
			Kind: device.Kind, Name: device.Name, Presence: string(device.Presence), ObservedAt: stamp, DriverReady: device.DriverReady,
		}); err != nil {
			return err
		}
		seen = append(seen, device.Fingerprint)
	}
	backends := make([]string, 0, len(discovery.Backends))
	for _, backend := range discovery.Backends {
		backends = append(backends, string(backend))
	}
	if err := q.MarkUnobservedWorkspaceTestDevicesOffline(ctx, db.MarkUnobservedWorkspaceTestDevicesOfflineParams{
		WorkspaceID: runtime.WorkspaceID, RuntimeID: runtime.ID, Backends: backends, Seen: seen, ObservedAt: stamp,
	}); err != nil {
		return err
	}
	if err := q.PruneExpiredWorkspaceTestDeviceLeases(ctx, db.PruneExpiredWorkspaceTestDeviceLeasesParams{
		WorkspaceID: runtime.WorkspaceID, RuntimeID: runtime.ID,
	}); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

func (h *Handler) UpdateTestDevicePolicy(w http.ResponseWriter, r *http.Request) {
	workspaceID, ok := parseUUIDOrBadRequest(w, ctxWorkspaceID(r.Context()), "workspace_id")
	if !ok {
		return
	}
	deviceID, ok := parseUUIDOrBadRequest(w, chi.URLParam(r, "deviceId"), "device_id")
	if !ok {
		return
	}
	ctx := r.Context()
	device, err := h.Queries.GetWorkspaceTestDevice(ctx, db.GetWorkspaceTestDeviceParams{WorkspaceID: workspaceID, ID: deviceID})
	if err != nil {
		writeError(w, http.StatusNotFound, "test device not found")
		return
	}
	rt, member, ok := h.requireRuntimeReadAccess(w, r, obsmetrics.RuntimeLookupSourceRuntimeAPI, uuidToString(device.RuntimeID))
	if !ok {
		return
	}
	if rt.OwnerID != member.UserID || rt.WorkspaceID != workspaceID {
		writeError(w, http.StatusForbidden, "runtime owner required to manage test devices")
		return
	}
	var input workspaceTestDevicePolicyRequest
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 512<<10))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&input) != nil || decoder.Decode(new(json.RawMessage)) != io.EOF || len(input.Name) > 180 ||
		input.ExpectedRevision < 0 || input.Policy.Validate() != nil {
		writeError(w, http.StatusBadRequest, "invalid test device policy")
		return
	}
	if err := h.saveTestDevicePolicy(ctx, device, input); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			writeError(w, http.StatusConflict, "test device settings changed")
			return
		}
		writeError(w, http.StatusInternalServerError, "failed to save test device settings")
		return
	}
	h.ListTestDevices(w, r)
}
