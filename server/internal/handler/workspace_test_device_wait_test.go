package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/multica-ai/multica/server/internal/auth"
	"github.com/multica-ai/multica/server/internal/middleware"
	"github.com/multica-ai/multica/server/internal/sandboxtest/devicepolicy"
	"github.com/multica-ai/multica/server/internal/testutil"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/stretchr/testify/require"
)

func TestDeviceE2EContinuesAfterBusyDeviceIsReleased(t *testing.T) {
	rt := testDeviceRuntime(t, testutil.Cols{"status": "online"})
	ctx := t.Context()
	workspace, runtime := uuidToString(rt.WorkspaceID), uuidToString(rt.ID)
	agent := dbfx.Agent(t, "Waiting device test agent", runtime)
	first := dbfx.Task(t, agent, testutil.Cols{"runtime_id": runtime, "status": "running"})
	issued := time.Now().UTC().Truncate(time.Microsecond)
	second := dbfx.Task(t, agent, testutil.Cols{"runtime_id": runtime, "status": "running", "dispatched_at": issued})
	member, err := testHandler.Queries.GetMemberByUserAndWorkspace(ctx, db.GetMemberByUserAndWorkspaceParams{
		WorkspaceID: rt.WorkspaceID, UserID: rt.OwnerID,
	})
	require.NoError(t, err)

	const application = "com.example.device-wait"
	require.NoError(t, testHandler.recordTestDeviceDiscovery(ctx, rt, protocol.TestDeviceDiscovery{
		Backends: []protocol.TestDeviceBackend{protocol.TestDeviceSimulator},
		Devices: []protocol.TestDeviceObservation{{
			Fingerprint: strings.Repeat("c", 64), Backend: protocol.TestDeviceSimulator, Platform: "ios", Kind: "simulator",
			Name: "Waiting QA iPhone", Presence: protocol.TestDeviceOnline, DriverReady: true,
		}},
	}, issued))
	device := findTestDevice(t, rt)
	policy, err := json.Marshal(devicepolicy.Policy{
		Grants: []devicepolicy.Grant{{
			Principal:    devicepolicy.Principal{Kind: "agent", ID: uuid.MustParse(agent)},
			Applications: []string{application}, Operations: []devicepolicy.Operation{devicepolicy.Launch, devicepolicy.ReadUI},
		}},
	})
	require.NoError(t, err)
	registered, err := testHandler.Queries.SetWorkspaceTestDevicePolicy(ctx, db.SetWorkspaceTestDevicePolicyParams{
		WorkspaceID: rt.WorkspaceID, ID: device.ID, Registered: true, ExpectedRevision: device.PolicyRevision, Policy: policy,
	})
	require.NoError(t, err)
	lease, err := testHandler.Queries.AcquireWorkspaceTestDeviceLease(ctx, db.AcquireWorkspaceTestDeviceLeaseParams{
		WorkspaceID: rt.WorkspaceID, DeviceID: device.ID, TaskID: parseUUID(first), AgentID: parseUUID(agent), MemberUserID: member.UserID,
		LeaseID: pgtype.UUID{Bytes: uuid.New(), Valid: true}, PolicyRevision: registered.PolicyRevision, Application: application,
		Operations: []string{"launch", "read_ui"}, BridgeDigest: strings.Repeat("d", 64), BridgeAction: json.RawMessage(`{}`),
		ExpiresAt: pgtype.Timestamptz{Time: issued.Add(time.Minute), Valid: true}, FreshAfter: pgtype.Timestamptz{Time: issued.Add(-time.Minute), Valid: true},
	})
	require.NoError(t, err)

	body, err := json.Marshal(deviceLeaseRequest{
		DeviceID: uuidToString(device.ID), Platform: "ios", Application: application, ExpectedText: "Ready",
	})
	require.NoError(t, err)
	ctx, cancel := context.WithTimeout(middleware.SetMemberContext(ctx, workspace, member), 8*time.Second)
	defer cancel()
	ctx = auth.WithTaskActor(ctx, auth.TaskActor{
		TaskID: second, RuntimeID: runtime, AgentID: agent, WorkspaceID: workspace, UserID: uuidToString(member.UserID),
		Bound: true, DispatchedAt: issued,
	})
	request := httptest.NewRequestWithContext(ctx, http.MethodPost, "/api/e2e/device", strings.NewReader(string(body)))
	request.Header.Set("X-User-ID", uuidToString(member.UserID))
	response := httptest.NewRecorder()
	done := make(chan struct{})
	go func() {
		defer close(done)
		testHandler.RunDeviceE2E(response, request)
	}()
	defer func() { cancel(); <-done }()

	select {
	case <-done:
		t.Fatalf("test returned while the device was busy: %d %s", response.Code, response.Body)
	case <-time.After(250 * time.Millisecond):
	}
	require.Eventually(t, func() bool {
		preview := testHandler.localReviewRelay.sandboxPreview(rt.WorkspaceID, rt.ID, parseUUID(second), false)
		return preview != nil && preview.WaitingForDevice
	}, time.Second, 25*time.Millisecond)
	testHandler.releaseTestDeviceLease(ctx, lease)

	var command *protocol.LocalReviewCommand
	require.Eventually(t, func() bool {
		command = testHandler.localReviewRelay.claim(workspace, runtime).Command
		return command != nil
	}, 6*time.Second, 25*time.Millisecond, "the waiting request did not dispatch after device release")
	require.Equal(t, second, command.PreviewTaskID)
	require.True(t, testHandler.localReviewRelay.complete(workspace, runtime, command.ID, protocol.LocalReviewResult{
		ClaimToken: command.ClaimToken, Page: json.RawMessage(`{"sandbox_id":"waiting-test","exit_code":0,"report":{"run":{"status":"passed"}}}`),
	}))
	<-done
	require.Equal(t, http.StatusOK, response.Code, response.Body.String())
	require.Contains(t, response.Body.String(), `"status":"passed"`)
	require.Nil(t, testHandler.localReviewRelay.sandboxPreview(rt.WorkspaceID, rt.ID, parseUUID(second), false))
}

func TestDeviceLeaseSerializesSimultaneousRequestsAcrossRuntimeAliases(t *testing.T) {
	for _, target := range []struct {
		platform string
		backend  protocol.TestDeviceBackend
		kind     string
		sameHost bool
	}{
		{"ios", protocol.TestDeviceSimulator, "simulator", false},
		{"macos", protocol.TestDeviceDesktop, "desktop", true},
		{"android", protocol.TestDeviceAndroid, "simulator", true},
	} {
		t.Run(target.platform, func(t *testing.T) {
			observation := protocol.TestDeviceObservation{
				Fingerprint: strings.Repeat("e", 64), Backend: target.backend, Platform: target.platform,
				Kind: target.kind, Name: "Shared QA device", Presence: protocol.TestDeviceOnline, DriverReady: true,
			}
			verifySharedDeviceLease(t, observation, target.sameHost)
		})
	}
}

func verifySharedDeviceLease(t *testing.T, observation protocol.TestDeviceObservation, sameHost bool) {
	t.Helper()
	ctx := t.Context()
	now := time.Now()
	hostID := uuid.NewString()
	registrationCount := 2
	if sameHost {
		registrationCount++
	}
	params := make([]db.AcquireWorkspaceTestDeviceLeaseParams, registrationCount)
	providers := []string{"codex", "claude", "codex"}
	for i := range params {
		daemonID := uuid.NewString()
		if sameHost && i < 2 {
			daemonID = hostID
		}
		runtime := testDeviceRuntime(t, testutil.Cols{"daemon_id": daemonID, "provider": providers[i]})
		require.NoError(t, testHandler.recordTestDeviceDiscovery(ctx, runtime, protocol.TestDeviceDiscovery{
			Backends: []protocol.TestDeviceBackend{observation.Backend}, Devices: []protocol.TestDeviceObservation{observation},
		}, now))
		device := findTestDevice(t, runtime)
		devicePolicy, err := testHandler.Queries.SetWorkspaceTestDevicePolicy(ctx, db.SetWorkspaceTestDevicePolicyParams{
			WorkspaceID: runtime.WorkspaceID, ID: device.ID, Registered: true, ExpectedRevision: device.PolicyRevision, Policy: json.RawMessage(`{}`),
		})
		require.NoError(t, err)
		agent := dbfx.Agent(t, "Racing device lease "+uuidToString(runtime.ID), uuidToString(runtime.ID))
		task := dbfx.Task(t, agent, testutil.Cols{"status": "running", "runtime_id": uuidToString(runtime.ID)})
		params[i] = db.AcquireWorkspaceTestDeviceLeaseParams{
			WorkspaceID: runtime.WorkspaceID, DeviceID: device.ID, TaskID: parseUUID(task), AgentID: parseUUID(agent), MemberUserID: runtime.OwnerID,
			LeaseID: pgtype.UUID{Bytes: uuid.New(), Valid: true}, PolicyRevision: devicePolicy.PolicyRevision, Application: "com.example.racing",
			Operations: []string{"launch", "read_ui"}, BridgeDigest: strings.Repeat("f", 64), BridgeAction: json.RawMessage(`{}`),
			ExpiresAt: pgtype.Timestamptz{Time: now.Add(time.Minute), Valid: true}, FreshAfter: pgtype.Timestamptz{Time: now.Add(-time.Minute), Valid: true},
		}
	}

	type attempt struct {
		index int
		err   error
	}
	start := make(chan struct{})
	results := make(chan attempt, 2)
	for i, input := range params[:2] {
		go func() {
			<-start
			_, err := testHandler.admitTestDeviceLease(ctx, input, pgtype.UUID{})
			results <- attempt{index: i, err: err}
		}()
	}
	close(start)
	winner, waiting := <-results, <-results
	if winner.err != nil {
		winner, waiting = waiting, winner
	}
	require.NoError(t, winner.err)
	require.ErrorIs(t, waiting.err, pgx.ErrNoRows)
	if sameHost {
		_, err := testHandler.admitTestDeviceLease(ctx, params[2], pgtype.UUID{})
		require.NoError(t, err, "an equal device fingerprint on a different host must remain available")
	}

	original := params[winner.index]
	_, err := testHandler.Queries.ClaimWorkspaceTestDeviceBridge(ctx, db.ClaimWorkspaceTestDeviceBridgeParams{
		WorkspaceID: original.WorkspaceID, DeviceID: original.DeviceID, LeaseID: original.LeaseID,
		BridgeDigest: original.BridgeDigest, FreshAfter: original.FreshAfter,
	})
	require.NoError(t, err)
	current, err := testHandler.Queries.GetWorkspaceTestDevice(ctx, db.GetWorkspaceTestDeviceParams{
		WorkspaceID: original.WorkspaceID, ID: original.DeviceID,
	})
	require.NoError(t, err)
	require.NoError(t, testHandler.saveTestDevicePolicy(ctx, current, workspaceTestDevicePolicyRequest{
		Registered: true, ExpectedRevision: current.PolicyRevision,
	}))
	_, err = testHandler.admitTestDeviceLease(ctx, params[waiting.index], pgtype.UUID{})
	require.ErrorIs(t, err, pgx.ErrNoRows, "a policy change cannot free a device while the previous test is operating")

	release := db.ReleaseWorkspaceTestDeviceLeaseParams{
		WorkspaceID: original.WorkspaceID, DeviceID: original.DeviceID, LeaseID: original.LeaseID, TaskID: original.TaskID,
	}
	released, err := testHandler.Queries.ReleaseWorkspaceTestDeviceLease(ctx, release)
	require.NoError(t, err)
	require.EqualValues(t, 1, released)
	next := params[waiting.index]
	alias := next.DeviceID
	next.DeviceID, next.PolicyRevision = original.DeviceID, original.PolicyRevision+1
	replacement, err := testHandler.admitTestDeviceLease(ctx, next, pgtype.UUID{})
	require.NoError(t, err)
	released, err = testHandler.Queries.ReleaseWorkspaceTestDeviceLease(ctx, release)
	require.NoError(t, err)
	require.Zero(t, released)
	devices, err := testHandler.Queries.ListWorkspaceTestDevices(ctx, original.WorkspaceID)
	require.NoError(t, err)
	observed := 0
	for _, device := range devices {
		if device.ID == original.DeviceID || device.ID == alias {
			require.Equal(t, replacement.TaskID, device.LeasedTaskID)
			observed++
		}
	}
	require.Equal(t, 2, observed)
}
