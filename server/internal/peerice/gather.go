// Package peerice gathers routes for the runtime's non-trickle WebRTC sessions.
package peerice

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/pion/webrtc/v4"
)

const relayCandidateGrace = 1500 * time.Millisecond

// Gather applies a local description and waits for either complete gathering or
// a relay candidate followed by a short window for direct candidates.
// Callers own the peer, including closing it after cancellation or failure.
func Gather(ctx context.Context, pc *webrtc.PeerConnection, description webrtc.SessionDescription) (webrtc.SessionDescription, error) {
	if err := ctx.Err(); err != nil {
		return webrtc.SessionDescription{}, err
	}
	gathered := webrtc.GatheringCompletePromise(pc)
	relaySeen := make(chan struct{})
	var relayOnce sync.Once
	pc.OnICECandidate(func(candidate *webrtc.ICECandidate) {
		if candidate != nil && candidate.Typ == webrtc.ICECandidateTypeRelay {
			relayOnce.Do(func() { close(relaySeen) })
		}
	})
	defer pc.OnICECandidate(nil)
	if err := pc.SetLocalDescription(description); err != nil {
		return webrtc.SessionDescription{}, fmt.Errorf("set local description: %w", err)
	}

	select {
	case <-ctx.Done():
	case <-gathered:
	case <-relaySeen:
		// A silent TURN transport can continue retransmitting while another relay is ready.
		timer := time.NewTimer(relayCandidateGrace)
		defer timer.Stop()
		select {
		case <-ctx.Done():
		case <-gathered:
		case <-timer.C:
		}
	}
	if err := ctx.Err(); err != nil {
		return webrtc.SessionDescription{}, err
	}
	local := pc.LocalDescription()
	if local == nil || local.SDP == "" {
		return webrtc.SessionDescription{}, errors.New("local ICE description is empty")
	}
	return *local, nil
}
