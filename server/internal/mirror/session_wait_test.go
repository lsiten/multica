package mirror

import (
	"context"
	"errors"
	"testing"
	"testing/synctest"
	"time"

	"github.com/multica-ai/multica/server/pkg/protocol"
)

func TestViewerWaitWakesOnFailure(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		store, _, identity := newTestSessionStore(t)
		session := createTestSession(t, store, identity)
		if _, err := store.ConsumeOffer(t.Context(), session.ID, identity); err != nil {
			t.Fatal(err)
		}
		scope := ViewerSessionScope{SessionID: session.ID, WorkspaceID: identity.WorkspaceID, RuntimeID: identity.RuntimeID, UserID: identity.UserID}
		result := make(chan SessionMetadata, 2)
		for range 2 {
			go func() {
				metadata, waited, err := store.ViewerMetadata(t.Context(), scope, 10*time.Second)
				if err != nil || !waited {
					t.Errorf("viewer wait = %t, %v; want a completed wait", waited, err)
				}
				result <- metadata
			}()
		}
		synctest.Wait()
		if len(result) != 0 {
			t.Fatal("an offered session returned before it changed state")
		}
		if err := store.SetFailure(t.Context(), session.ID, identity, protocol.MirrorAnswerFailurePermissionDenied); err != nil {
			t.Fatal(err)
		}
		synctest.Wait()
		for range 2 {
			select {
			case metadata := <-result:
				if metadata.State != SessionStateFailed || metadata.FailureReason != protocol.MirrorAnswerFailurePermissionDenied {
					t.Fatalf("unexpected failure metadata: state=%s reason=%s", metadata.State, metadata.FailureReason)
				}
			default:
				t.Fatal("a waiter remained parked after failure")
			}
		}
	})
}

func TestViewerWaitBoundsAndCancellation(t *testing.T) {
	for _, outcome := range []string{"deadline", "expiry", "purge", "cancellation"} {
		t.Run(outcome, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				_, clock, identity := newTestSessionStore(t)
				var options SessionStoreOptions
				if outcome == "purge" {
					options.Clock = clock
				}
				if outcome == "expiry" {
					options.TTL = 2 * time.Second
				}
				store := NewSessionStore(options)
				session := createTestSession(t, store, identity)
				if _, err := store.ConsumeOffer(t.Context(), session.ID, identity); err != nil {
					t.Fatal(err)
				}
				scope := ViewerSessionScope{SessionID: session.ID, WorkspaceID: identity.WorkspaceID, RuntimeID: identity.RuntimeID, UserID: identity.UserID}
				ctx, cancel := context.WithCancel(t.Context())
				defer cancel()
				completed := make(chan struct{})
				var metadata SessionMetadata
				var err error
				var waited bool
				start := time.Now()
				go func() {
					defer close(completed)
					metadata, waited, err = store.ViewerMetadata(ctx, scope, 10*time.Second)
				}()
				synctest.Wait()
				switch outcome {
				case "purge":
					clock.Advance(time.Minute)
					if count, err := store.PurgeExpired(t.Context()); count != 1 || err != nil {
						t.Fatalf("PurgeExpired = %d, %v", count, err)
					}
				case "cancellation":
					cancel()
					if err := store.SetAnswer(t.Context(), session.ID, identity, protocol.MirrorSessionDescription{Type: "answer", SDP: "answer-sdp"}); err != nil {
						t.Fatal(err)
					}
				}
				<-completed
				if !waited {
					t.Fatal("status did not wait on an offered session")
				}
				elapsed := time.Since(start)
				switch outcome {
				case "deadline":
					if elapsed != 10*time.Second || err != nil || metadata.State != SessionStateOffered {
						t.Fatalf("bounded wait = %s, %v after %s; want offered after 10s", metadata.State, err, elapsed)
					}
				case "expiry":
					if elapsed != 2*time.Second || !errors.Is(err, ErrSessionExpired) {
						t.Fatalf("expiry wait = %v after %s; want expired after 2s", err, elapsed)
					}
				case "purge":
					if elapsed != 0 || !errors.Is(err, ErrSessionExpired) {
						t.Fatalf("purge wait = %v after %s; want immediate expiry", err, elapsed)
					}
				case "cancellation":
					if elapsed != 0 || !errors.Is(err, context.Canceled) {
						t.Fatalf("canceled wait = %v after %s; want immediate context cancellation", err, elapsed)
					}
					answer, err := store.Answer(t.Context(), session.ID, identity)
					if err != nil || answer.SDP != "answer-sdp" {
						t.Fatalf("a later read could not consume the answer after cancellation: %v", err)
					}
				}
			})
		})
	}
}
