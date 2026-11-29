package handler

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/mirror"
	"github.com/multica-ai/multica/server/internal/testutil"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

type mirrorWaitClock struct {
	armed  atomic.Bool
	read   chan struct{}
	offset atomic.Int64
}

func (c *mirrorWaitClock) Now() time.Time {
	if c.armed.CompareAndSwap(true, false) {
		close(c.read)
	}
	return time.Now().Add(time.Duration(c.offset.Load()))
}

func TestMirrorStatusWait(t *testing.T) {
	for _, outcome := range []string{"answer", "managed_answer", "membership_removed", "grant_revoked", "closed"} {
		t.Run(outcome, func(t *testing.T) {
			viewer := dbfx.User(t, "Mirror wait viewer", "mirror-wait-"+outcome+"@example.test")
			dbfx.Member(t, testWorkspaceID, viewer, "member")
			managed := outcome == "managed_answer" || outcome == "grant_revoked"
			cols := testutil.Cols{
				"workspace_id": testWorkspaceID,
				"owner_id":     testUserID,
				"daemon_id":    "mirror-wait-daemon",
				"visibility":   "public",
				"status":       "online",
			}
			if managed {
				cols["metadata"] = testutil.Raw(`'{"capabilities":["mirror-viewer-grant-v1"]}'::jsonb`)
			}
			runtimeID := dbfx.Runtime(t, "Mirror wait runtime", cols)
			clock := &mirrorWaitClock{read: make(chan struct{})}
			h := *testHandler
			h.MirrorSessions = mirror.NewSessionStore(mirror.SessionStoreOptions{Clock: clock})
			h.MirrorGrants = mirror.NewViewerGrantStore()
			identity := mirror.SessionIdentity{
				WorkspaceID: testWorkspaceID, RuntimeID: runtimeID, UserID: viewer,
				DaemonID: "mirror-wait-daemon", ViewerID: "mirror-wait-viewer",
			}
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			session, err := h.MirrorSessions.Create(ctx, mirror.CreateSessionInput{
				Identity: identity, Offer: protocol.MirrorSessionDescription{Type: "offer", SDP: "offer-sdp"},
			})
			if err != nil {
				t.Fatal(err)
			}
			if _, err := h.MirrorSessions.ConsumeOffer(ctx, session.ID, identity); err != nil {
				t.Fatal(err)
			}
			if managed {
				grant := protocol.MirrorViewerGrant{
					SessionID: session.ID, WorkspaceID: testWorkspaceID, RuntimeID: runtimeID,
					UserID: viewer, ViewerID: identity.ViewerID, ExpiresAt: time.Now().Add(time.Minute),
				}
				if err := h.MirrorGrants.Add(mirror.ViewerGrantRecord{
					Grant: grant, DaemonID: identity.DaemonID, CredentialKind: "jwt", CredentialExpiry: grant.ExpiresAt, Active: true,
				}, time.Now()); err != nil {
					t.Fatal(err)
				}
			}
			request := func(user string) *http.Request {
				path := "/api/runtimes/" + runtimeID + "/mirror/sessions/" + session.ID + "?wait_for_answer=1"
				return withURLParams(newRequestAs(user, http.MethodGet, path, nil).WithContext(ctx),
					"runtimeId", runtimeID, "sessionId", session.ID)
			}
			testutil.Call(t, h.GetMirrorSession, request(testUserID)).Want(http.StatusNotFound)
			clock.armed.Store(true)
			done := make(chan *httptest.ResponseRecorder, 1)
			go func() {
				rec := httptest.NewRecorder()
				h.GetMirrorSession(rec, request(viewer))
				done <- rec
			}()
			select {
			case <-clock.read:
			case <-ctx.Done():
				t.Fatal("status request never started observing the session")
			}

			if outcome == "membership_removed" {
				dbfx.Exec(t, "DELETE FROM member WHERE workspace_id = $1 AND user_id = $2", testWorkspaceID, viewer)
			}
			if outcome == "grant_revoked" {
				if _, ok := h.MirrorGrants.Remove(session.ID); !ok {
					t.Fatal("viewer grant was absent before revocation")
				}
			}
			answer := protocol.MirrorSessionDescription{Type: "answer", SDP: "answer-sdp"}
			if outcome == "closed" {
				err = h.MirrorSessions.Close(ctx, session.ID, identity)
			} else {
				err = h.MirrorSessions.SetAnswer(ctx, session.ID, identity, answer)
			}
			if err != nil {
				t.Fatal(err)
			}
			var rec *httptest.ResponseRecorder
			select {
			case rec = <-done:
			case <-ctx.Done():
				t.Fatal("status request did not wake after the state changed")
			}

			if outcome == "membership_removed" || outcome == "grant_revoked" {
				want := http.StatusNotFound
				if outcome == "grant_revoked" {
					want = http.StatusForbidden
				}
				if rec.Code != want {
					t.Fatalf("status after %s = %d; want %d", outcome, rec.Code, want)
				}
				if unconsumed, err := h.MirrorSessions.Answer(ctx, session.ID, identity); err != nil || unconsumed != answer {
					t.Fatalf("answer was consumed after authorization loss: %v", err)
				}
				return
			}
			if rec.Code != http.StatusOK {
				t.Fatalf("status after %s = %d; want 200", outcome, rec.Code)
			}
			var response mirrorSessionResponse
			if err := json.Unmarshal(rec.Body.Bytes(), &response); err != nil {
				t.Fatal(err)
			}
			if outcome == "closed" {
				if response.State != mirror.SessionStateClosed || response.Answer != nil {
					t.Fatalf("closed session state = %q, carrying answer: %t", response.State, response.Answer != nil)
				}
				return
			}
			if response.State != mirror.SessionStateAnswered || response.Answer == nil || *response.Answer != answer {
				t.Fatalf("answered session state = %q, carrying expected answer: %t", response.State, response.Answer != nil && *response.Answer == answer)
			}
			if _, err := h.MirrorSessions.Answer(ctx, session.ID, identity); !errors.Is(err, mirror.ErrSessionReplay) {
				t.Fatalf("SDP replay returned %v, want ErrSessionReplay", err)
			}
			if outcome == "managed_answer" {
				readPlayback := func() *http.Request {
					r := request(viewer)
					r.URL.RawQuery += "&status_only=1"
					return r
				}
				for _, phase := range []string{"consumed", "expired"} {
					if phase == "expired" {
						clock.offset.Store(int64(time.Until(session.ExpiresAt) + time.Second))
					}
					res := testutil.Call(t, h.GetMirrorSession, readPlayback()).Want(http.StatusOK)
					if res.Header().Get("Cache-Control") != "no-store" {
						t.Fatal("playback authorization should not be cached")
					}
					status := res.Map()
					if status["state"] != string(mirror.SessionStateAnswered) || status["viewer_grant"] == nil {
						t.Fatalf("playback status lost the live grant after signaling was %s", phase)
					}
					if _, answer := status["answer"]; answer {
						t.Fatalf("playback status included SDP after signaling was %s", phase)
					}
					if _, iceConfig := status["ice_config"]; iceConfig {
						t.Fatalf("playback status included ICE credentials after signaling was %s", phase)
					}
				}
				if _, removed := h.MirrorGrants.Remove(session.ID); !removed {
					t.Fatal("expected the playback grant to be active")
				}
				testutil.Call(t, h.GetMirrorSession, readPlayback()).Want(http.StatusForbidden)
			}
		})
	}
}
