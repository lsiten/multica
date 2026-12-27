package daemon

import (
	"context"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/stretchr/testify/require"
)

func TestVscreenViewerRevocationScopesPendingNegotiations(t *testing.T) {
	d := &Daemon{
		cfg:                        Config{ServerBaseURL: "https://fixture.invalid"},
		workspaces:                 map[string]*workspaceState{"ws": {runtimeIDs: []string{"rt"}}},
		runtimeIndex:               map[string]Runtime{"rt": {ID: "rt"}},
		vscreenServerGeneration:    "server-2",
		mirrorConnectionGeneration: 2,
	}
	state := d.vscreenRuntime()
	grant := protocol.MirrorViewerRevokePayload{
		WorkspaceID: "ws", RuntimeID: "rt", DaemonGeneration: "server-2",
		ViewerID: "viewer", SessionID: "session", GrantID: "grant",
	}
	pending := func(key vscreenGrantKey) context.Context {
		ctx, cancel := context.WithCancel(t.Context())
		t.Cleanup(cancel)
		state.grants[key] = vscreenGrantEntry{cancel: cancel, expires: time.Now().Add(time.Minute)}
		return ctx
	}
	current := vscreenGrantKey{"rt", "session", "viewer", "grant"}
	original := pending(current)
	replacement := pending(vscreenGrantKey{"rt", "replacement", "viewer", "grant-2"})
	sibling := pending(vscreenGrantKey{"rt", "sibling", "other-viewer", "grant-3"})
	revoke := func(p protocol.MirrorViewerRevokePayload, generation mirrorConnectionGeneration) {
		d.handleVscreenViewerRevoke(mirrorOfferMessage{raw: marshalRaw(p), controlGeneration: generation})
	}
	stale := grant
	stale.DaemonGeneration = "server-1"
	revoke(stale, 2)
	revoke(grant, 1)
	require.NoError(t, original.Err())
	revoke(grant, 2)
	revoke(grant, 2)
	require.ErrorIs(t, original.Err(), context.Canceled)

	// A delayed renewal cannot reopen a canceled negotiation.
	d.handleVscreenViewerRenew(mirrorOfferMessage{
		controlGeneration: 2,
		raw: marshalRaw(protocol.MirrorViewerRenewPayload{DaemonGeneration: "server-2", Grant: protocol.MirrorViewerGrant{
			WorkspaceID: grant.WorkspaceID, RuntimeID: grant.RuntimeID, SessionID: grant.SessionID,
			ViewerID: grant.ViewerID, GrantID: grant.GrantID, ExpiresAt: time.Now().Add(time.Hour),
		}}),
	})
	require.True(t, state.grants[current].revoked)

	// A revocation that beats its offer must also block that exact future offer.
	early := grant
	early.SessionID, early.GrantID = "late", "late-grant"
	revoke(early, 2)
	tombstone := state.grants[vscreenGrantKey{"rt", "late", "viewer", "late-grant"}]
	require.True(t, tombstone.revoked && tombstone.expires.After(time.Now()))
	require.NoError(t, replacement.Err())
	require.NoError(t, sibling.Err())
}
