package handler

import (
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/multica-ai/multica/server/pkg/protocol"
)

func TestMirrorControlCumulativeScroll(t *testing.T) {
	broker := newMirrorControlBroker()
	lease, ok := broker.activateDirect("workspace", "runtime", "daemon", "member", "control", "session", time.Now())
	if !ok {
		t.Fatal("could not start control")
	}
	stream := uuid.New()
	send := func(seq, batch uint64, pos float64, total, want int, valid bool) {
		t.Helper()
		if fresh, full := lease.moves.record(stream, seq); !fresh || full || !lease.moves.lockCurrent(stream, seq) {
			t.Fatal("expected current sample")
		}
		defer lease.moves.dispatch.Unlock()
		input := protocol.AgentDesktopControlInput{Source: protocol.MirrorSource{Kind: protocol.MirrorSourcePhysical, SourceID: "a"},
			Action: protocol.AgentDesktopControlScroll, X: &pos, Y: &pos, DX: -total, DY: total}
		if got := lease.moves.scrollDelta(stream, batch, &input); got != valid || (got && (input.DY != want || input.DX != -want)) {
			t.Fatalf("sample %d: valid=%v wheel=(%d,%d), want valid=%v wheel=(%d,%d)", seq, got, input.DX, input.DY, valid, -want, want)
		}
	}
	send(1, 1, .5, 3, 3, true)
	send(3, 1, .5, 8, 5, true)
	for _, late := range []uint64{2, 3} {
		if fresh, _ := lease.moves.record(stream, late); fresh {
			t.Fatal("superseded scroll was applied again")
		}
	}
	send(4, 1, .5, 8, 0, true)
	send(5, 1, .5, 0, -8, true)
	send(6, 1, .5, -10, -10, true)
	send(7, 1, .4, -20, 0, false)
	send(8, 1, .5, 200, 0, false)
	send(9, 1, .5, -12, -2, true)
	send(11, 10, .8, 7, 7, true)
	send(12, 1, .5, 4, 0, false)
	stream = uuid.New()
	send(1, 1, .8, 7, 7, true)
}

func TestMirrorControlBrokerRequiresApprovalAndExpiresByIdle(t *testing.T) {
	// Given
	broker := newMirrorControlBroker()
	now := time.Date(2026, 11, 15, 1, 0, 0, 0, time.UTC)

	// When
	requested := broker.request("runtime-1", "workspace-1", "member-1", "", now)
	ownerView := broker.status("runtime-1", "owner-1", "", true, now.Add(time.Second))

	// Then
	if requested.State != "waiting_for_approval" || requested.Request == nil {
		t.Fatalf("request state=%+v", requested)
	}
	if ownerView.State != "approval_pending" || ownerView.RequestedBy != "member-1" {
		t.Fatalf("owner view=%+v", ownerView)
	}
	pending, ok := broker.pending("runtime-1", requested.Request.ID, now.Add(time.Second))
	if !ok {
		t.Fatal("pending request was not available for approval")
	}
	lease, activated := broker.activate(pending, "daemon-1", "control-1", now.Add(time.Second))
	if !activated {
		t.Fatal("approved request did not activate")
	}
	if lease.UserID != "member-1" {
		t.Fatalf("lease user=%q", lease.UserID)
	}
	if view := broker.status("runtime-1", "member-1", "", false, now.Add(time.Minute)); view.State != "controlling" {
		t.Fatalf("controlling state=%+v", view)
	}
	if _, active := broker.touch("runtime-1", "member-1", "", "", now.Add(time.Minute+mirrorControlIdleTimeout)); active {
		t.Fatal("expired idle lease remained active")
	}
}

func TestMirrorControlBrokerCancelsPendingRequest(t *testing.T) {
	// Given
	broker := newMirrorControlBroker()
	now := time.Date(2026, 11, 15, 1, 0, 0, 0, time.UTC)
	requested := broker.request("runtime-1", "workspace-1", "member-1", "", now)

	// When
	cancelled := broker.cancelRequest("runtime-1", "member-1", "")

	// Then
	if !cancelled || requested.Request == nil {
		t.Fatal("pending request was not cancelled")
	}
	if _, ok := broker.pending("runtime-1", requested.Request.ID, now.Add(time.Second)); ok {
		t.Fatal("cancelled request remained pending")
	}
}

func TestMirrorControlBrokerDistinguishesSelfReleaseFromForceEnd(t *testing.T) {
	// Given
	broker := newMirrorControlBroker()
	now := time.Date(2026, 11, 15, 1, 0, 0, 0, time.UTC)
	if _, activated := broker.activateDirect(
		"workspace-1",
		"runtime-1",
		"daemon-1",
		"controller-1",
		"control-1", "",
		now,
	); !activated {
		t.Fatal("test lease did not activate")
	}

	// When
	selfRelease := broker.release("runtime-1", "someone-else", "", "control-1", now)
	forceRelease := broker.takeBack("runtime-1", "control-1", now)

	// Then
	if selfRelease != nil {
		t.Fatal("an unrelated member ended another controller's lease")
	}
	if forceRelease == nil || forceRelease.UserID != "controller-1" {
		t.Fatalf("force release=%+v", forceRelease)
	}
	if _, active := broker.touch("runtime-1", "controller-1", "", "", now.Add(time.Second)); active {
		t.Fatal("force-ended lease remained active")
	}
}

func TestMirrorControlBoundToViewer(t *testing.T) {
	b := newMirrorControlBroker()
	now := time.Now()
	pending := b.request("runtime", "workspace", "member", "first", now).Request
	if b.cancelRequest("runtime", "member", "second") || !b.cancelRequest("runtime", "member", "first") {
		t.Fatal("wrong viewer cancelled request")
	}
	if _, ok := b.activate(pending, "daemon", "stale", now); ok {
		t.Fatal("cancelled request activated")
	}
	pending = b.request("runtime", "workspace", "member", "second", now).Request
	if _, ok := b.activate(pending, "daemon", "current", now); !ok {
		t.Fatal("approval failed")
	}
	for _, bad := range [][3]string{{"member", "first", "current"}, {"member", "second", "stale"}, {"other", "second", "current"}, {"member", "", ""}} {
		if _, ok := b.touch("runtime", bad[0], bad[1], bad[2], now); ok {
			t.Fatal("invalid input accepted")
		}
	}
	if b.end("runtime", "member", "first") != nil {
		t.Fatal("stale viewer stopped control")
	}
	if _, ok := b.touch("runtime", "member", "second", "current", now); !ok {
		t.Fatal("valid control lost")
	}
}

func TestMirrorControlDropsDelayedMovesOnTheSameLease(t *testing.T) {
	b := newMirrorControlBroker()
	now := time.Now()
	first, ok := b.activateDirect("workspace", "runtime", "daemon", "member", "lease", "", now)
	if !ok {
		t.Fatal("could not acquire lease")
	}
	second, ok := b.touch("runtime", "member", "", "lease", now)
	if !ok || first.moves != second.moves {
		t.Fatal("lease snapshots must share ordering")
	}
	stream := uuid.New()
	if fresh, _ := first.moves.record(stream, 1); !fresh || !first.moves.lockCurrent(stream, 1) {
		t.Fatal("first movement must be dispatched")
	}
	if fresh, _ := second.moves.record(stream, 2); !fresh {
		t.Fatal("could not queue second movement")
	}
	queued := make(chan bool, 1)
	go func() {
		acquired := second.moves.lockCurrent(stream, 2)
		if acquired {
			second.moves.dispatch.Unlock()
		}
		queued <- acquired
	}()
	if fresh, _ := first.moves.record(stream, 4); !fresh {
		t.Fatal("latest sample must replace the waiting position")
	}
	first.moves.dispatch.Unlock()
	if <-queued {
		t.Fatal("a superseded move reached the daemon")
	}
	for _, seq := range []uint64{3, 4} {
		if fresh, _ := first.moves.record(stream, seq); fresh {
			t.Fatal("late or duplicate move accepted")
		}
	}
	if !second.moves.lockCurrent(stream, 4) {
		t.Fatal("latest movement was lost")
	}
	second.moves.dispatch.Unlock()
	if fresh, _ := first.moves.record(uuid.New(), 1); !fresh {
		t.Fatal("a different browser must have its own sequence")
	}
}

func TestMirrorControlRejectsMovesForReplacedLease(t *testing.T) {
	b := newMirrorControlBroker()
	now := time.Now()
	if _, ok := b.activateDirect("workspace", "runtime", "daemon", "user", "current", "", now); !ok {
		t.Fatal("could not acquire lease")
	}
	if _, ok := b.touch("runtime", "user", "", "old", now); ok {
		t.Fatal("move from old lease accepted")
	}
	if _, ok := b.touch("runtime", "user", "", "", now); !ok {
		t.Fatal("legacy unsequenced controller must still work")
	}
}

func TestMirrorControlBrokerRejectsStaleManagerAction(t *testing.T) {
	now := time.Now()
	broker := newMirrorControlBroker()
	requested := broker.request("runtime", "workspace", "member", "session", now)
	if broker.deny("runtime", requested.Request.ID, now.Add(mirrorControlRequestTTL)) {
		t.Fatal("expired request denied as if active")
	}
	requested = broker.request("runtime", "workspace", "member", "session", now)
	if _, ok := broker.activate(requested.Request, "daemon", "current", now); !ok {
		t.Fatal("approval failed")
	}
	if broker.takeBack("runtime", "old", now) != nil {
		t.Fatal("stale manager ended a new lease")
	}
	if broker.status("runtime", "owner", "", true, now).State != "other_controller" {
		t.Fatal("active lease was lost")
	}
	ended := broker.takeBack("runtime", "current", now)
	if ended == nil || ended.ID != "current" || broker.takeBack("runtime", "current", now) != nil {
		t.Fatal("lease did not settle exactly once")
	}
}

func TestControlReleaseRequiresObservedLeaseAndRequester(t *testing.T) {
	broker := newMirrorControlBroker()
	now := time.Now()
	request := broker.request("runtime", "workspace", "user", "viewer", now).Request
	if broker.withdraw("runtime", "user", "viewer", "old") || broker.withdraw("runtime", "other", "viewer", request.ID) {
		t.Fatal("unrelated cancel removed a pending request")
	}
	if !broker.withdraw("runtime", "user", "viewer", request.ID) {
		t.Fatal("request not withdrawn")
	}
	for _, id := range []string{"first", "second"} {
		if _, ok := broker.activateDirect("workspace", "runtime", "daemon", "user", id, "viewer", now); !ok {
			t.Fatal("failed to start lease")
		}
		if broker.release("runtime", "user", "other", id, now) != nil || broker.release("runtime", "other", "viewer", id, now) != nil ||
			broker.release("runtime", "user", "viewer", "", now) != nil || broker.end("runtime", "", "") != nil {
			t.Fatal("ended an unrelated lease")
		}
		if id == "second" && broker.release("runtime", "user", "viewer", "first", now) != nil {
			t.Fatal("delayed release ended the new lease")
		}
		if broker.release("runtime", "user", "viewer", id, now) == nil || broker.release("runtime", "user", "viewer", id, now) != nil {
			t.Fatal("lease not released exactly once")
		}
	}
}
