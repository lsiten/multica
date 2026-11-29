package mirror

import (
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/pion/webrtc/v4"
)

const (
	videoKeyframeRequest  = "mirror:request-keyframe"
	videoKeyframeInterval = time.Second
	videoProbeRequest     = "mirror:playback-probe:"
	videoProbeReply       = "mirror:playback-ack:"
)

func (m *RuntimeMirror) bindVideoMetadata(peer *mirrorPeer, channel *webrtc.DataChannel, cleanup func() error) {
	peer.mu.Lock()
	if peer.closed || peer.video.metadata != nil || channel.Label() != "mirror-metadata" || !channel.Ordered() {
		peer.mu.Unlock()
		_ = channel.Close()
		return
	}
	peer.video.metadata = channel
	peer.mu.Unlock()

	channel.OnOpen(func() {
		if err := m.sendVideoMetadata(peer, 0, true); err != nil {
			_ = cleanup()
		}
	})
	channel.OnMessage(func(message webrtc.DataChannelMessage) {
		if !message.IsString {
			return
		}
		text := string(message.Data)
		var err error
		if text == videoKeyframeRequest {
			err = peer.requestVideoKeyframe(channel)
		} else if token, ok := strings.CutPrefix(text, videoProbeRequest); ok {
			err = peer.replyToPlaybackProbe(channel, token)
		}
		if err != nil {
			_ = cleanup()
		}
	})
	channel.OnClose(func() { _ = cleanup() })
}

func (peer *mirrorPeer) replyToPlaybackProbe(channel *webrtc.DataChannel, token string) error {
	if len(token) == 0 || len(token) > 10 {
		return nil
	}
	sequence, err := strconv.ParseUint(token, 10, 32)
	if err != nil || sequence == 0 {
		return nil
	}
	peer.mu.Lock()
	defer peer.mu.Unlock()
	now := time.Now()
	video := peer.video
	if peer.closed || !peer.negotiationCommitted || video == nil || video.metadata != channel ||
		peer.grant == nil || !now.Before(peer.grant.deadline) ||
		now.Sub(video.lastProbe) < time.Second || channel.BufferedAmount() > 64*1024 {
		return nil
	}
	video.lastProbe = now
	return channel.SendText(videoProbeReply + token)
}

// A nil channel identifies feedback received on this peer's RTCP sender.
func (peer *mirrorPeer) requestVideoKeyframe(channel *webrtc.DataChannel) error {
	peer.mu.Lock()
	video := peer.video
	now := time.Now()
	if peer.closed || !peer.negotiationCommitted || video.subscription == nil ||
		peer.grant == nil || !now.Before(peer.grant.deadline) ||
		(channel != nil && video.metadata != channel) ||
		video.keyframePending || now.Sub(video.lastKeyframe) < videoKeyframeInterval {
		peer.mu.Unlock()
		return nil
	}
	video.lastKeyframe = now
	video.keyframePending = true
	sub := video.subscription
	peer.mu.Unlock()

	// A native request must not block grant revocation or peer teardown.
	err := sub.ForceKeyframe()

	peer.mu.Lock()
	video.keyframePending = false
	peer.mu.Unlock()
	if err != nil {
		return fmt.Errorf("mirror: request viewer keyframe: %w", err)
	}
	return nil
}
