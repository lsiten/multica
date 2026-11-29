package mirror

import (
	"fmt"
	"time"

	"github.com/pion/webrtc/v4"
)

const videoRevocationDrain = 250 * time.Millisecond

// stopRevokedVideo leaves only the control channel alive briefly after the
// caller closes media admission under the peer lock.
func stopRevokedVideo(video *videoPeer) error {
	stopErr := video.sender.Stop()
	if channel := video.metadata; channel != nil && channel.ReadyState() == webrtc.DataChannelStateOpen {
		drainVideoRevocation(channel)
	}
	if stopErr != nil {
		return fmt.Errorf("mirror: stop revoked video sender: %w", stopErr)
	}
	return nil
}

func drainVideoRevocation(channel *webrtc.DataChannel) {
	drained := make(chan struct{}, 1)
	channel.SetBufferedAmountLowThreshold(0)
	channel.OnBufferedAmountLow(func() {
		select {
		case drained <- struct{}{}:
		default:
		}
	})
	if err := (channelFrameSink{channel: channel}).SendCaptureError(CaptureErrorMessage{
		Type:   CaptureErrorMessageType,
		Reason: "viewer_revoked",
	}); err != nil {
		// The transport can already be gone when the revoke arrives.
		return
	}
	timer := time.NewTimer(videoRevocationDrain)
	defer timer.Stop()
	for channel.BufferedAmount() > 0 && channel.ReadyState() == webrtc.DataChannelStateOpen {
		select {
		case <-drained:
		case <-timer.C:
			return
		}
	}
}
