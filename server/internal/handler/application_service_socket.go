package handler

import (
	"context"
	"net/http"
	"slices"
	"time"

	"github.com/gorilla/websocket"
	"github.com/multica-ai/multica/server/internal/applicationgateway"
	"github.com/multica-ai/multica/server/internal/auth"
	db "github.com/multica-ai/multica/server/pkg/db/generated"
)

const applicationServiceRevalidationInterval = time.Second

func (h *Handler) authorizeApplicationServiceSocket(w http.ResponseWriter, r *http.Request, runtime db.AgentRuntime) bool {
	identity := auth.ApplicationServiceIdentityFromContext(r.Context())
	if identity.TokenHash == "" {
		return true
	}
	grant, err := h.Queries.GetApplicationServiceGrant(r.Context(), identity.TokenHash)
	if err != nil || !applicationServiceGrantMatches(identity, grant) || uuidToString(runtime.ID) != identity.RuntimeID || uuidToString(runtime.WorkspaceID) != identity.WorkspaceID {
		writeApplicationServiceCredentialError(w, err)
		return false
	}
	return true
}

// applicationServiceSocket owns its watcher until Control or scoped Attach
// returns. Expiry is a deadline, and live authority is rechecked without a cache
// at most every second; an unavailable authority fails closed.
func (h *Handler) applicationServiceSocket(r *http.Request, connection *websocket.Conn) (context.Context, func()) {
	identity := auth.ApplicationServiceIdentityFromContext(r.Context())
	if identity.TokenHash == "" {
		return r.Context(), func() {}
	}
	ctx, cancel := context.WithCancel(r.Context())
	multiplex := connection.Subprotocol() == applicationgateway.MultiplexProtocol
	done := make(chan struct{})
	go func() {
		defer close(done)
		ticker := time.NewTicker(applicationServiceRevalidationInterval)
		defer ticker.Stop()
		expiresAt := identity.ExpiresAt
		expiry := time.NewTimer(time.Until(expiresAt))
		defer expiry.Stop()
		for {
			select {
			case <-ctx.Done():
				connection.Close()
				return
			case <-expiry.C:
				cancel()
				connection.Close()
				return
			case <-ticker.C:
				queryCtx, stop := context.WithDeadline(ctx, minTime(expiresAt, time.Now().Add(time.Second)))
				grant, err := h.Queries.GetApplicationServiceGrant(queryCtx, identity.TokenHash)
				stop()
				if err != nil || !applicationServiceGrantMatches(identity, grant) || multiplex && !slices.Contains(grant.Operations, "tunnel_data") {
					cancel()
					connection.Close()
					return
				}
				if !grant.ExpiresAt.Time.Equal(expiresAt) {
					expiresAt = grant.ExpiresAt.Time
					expiry.Reset(time.Until(expiresAt))
				}
			}
		}
	}()
	return ctx, func() { cancel(); <-done }
}

func minTime(a, b time.Time) time.Time {
	if a.Before(b) {
		return a
	}
	return b
}
