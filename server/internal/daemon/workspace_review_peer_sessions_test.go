package daemon

import (
	"testing"
	"testing/synctest"
	"time"

	"github.com/stretchr/testify/require"
)

func TestWorkspaceReviewPeerLeaseExpiresUnrenewed(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		registry := workspaceReviewPeers{}
		session, err := newWorkspaceReviewSession(t.Context(), workspaceReviewPeerScope{})
		require.NoError(t, err)
		defer session.cancel()
		require.True(t, registry.reserve(session))
		admittedAt := time.Now()
		expires, err := registry.admit(session, workspaceReviewPeerTarget{})
		require.NoError(t, err)
		require.Equal(t, admittedAt.Add(time.Minute).UTC(), expires)

		<-session.life.Done()
		require.Equal(t, expires, time.Now().UTC())
		require.False(t, registry.active(session))
		_, err = registry.refresh(session)
		require.ErrorIs(t, err, errWorkspaceReviewPeerScope)
		t.Log("the unrenewed 60-second lease canceled the session and prevented renewal before the five-minute hard limit")
	})
}
