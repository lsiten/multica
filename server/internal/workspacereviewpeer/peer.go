// Package workspacereviewpeer carries bounded read-only workspace requests over
// an ordered WebRTC data channel. Callers own authorization and SDP signaling.
package workspacereviewpeer

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/multica-ai/multica/server/internal/peerice"
	"github.com/pion/webrtc/v4"
)

const (
	handshakeTimeout = 15 * time.Second
	operationTimeout = 10 * time.Second
	peerLifetime     = 5 * time.Minute
)

type peer struct {
	ctx         context.Context
	cancel      context.CancelCauseFunc
	pc          *webrtc.PeerConnection
	dc          *webrtc.DataChannel
	ready       chan struct{}
	closePC     func() error
	maxBuffered uint64
}

func newPeer(ctx context.Context, config webrtc.Configuration) (*peer, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	var settings webrtc.SettingEngine
	if config.ICETransportPolicy == webrtc.ICETransportPolicyRelay {
		// The relay-only policy leaves no direct candidate to wait for.
		settings.SetRelayAcceptanceMinWait(0)
	}
	settings.SetSCTPMaxReceiveBufferSize(128 * 1024)
	settings.SetSCTPMaxMessageSize(MaxResponseBytes)
	pc, err := webrtc.NewAPI(webrtc.WithSettingEngine(settings)).NewPeerConnection(config)
	if err != nil {
		return nil, fmt.Errorf("create workspace review peer: %w", err)
	}
	negotiated, ordered, id := true, true, uint16(ChannelID)
	dc, err := pc.CreateDataChannel(ChannelLabel, &webrtc.DataChannelInit{Negotiated: &negotiated, Ordered: &ordered, ID: &id})
	if err != nil {
		return nil, errors.Join(fmt.Errorf("create workspace review data channel: %w", err), pc.Close())
	}

	lifetime, endLifetime := context.WithTimeout(ctx, peerLifetime)
	lifetime, cancel := context.WithCancelCause(lifetime)
	p := &peer{ctx: lifetime, cancel: cancel, pc: pc, dc: dc, ready: make(chan struct{}), maxBuffered: MaxResponseBytes}
	p.closePC = sync.OnceValue(func() error {
		defer endLifetime()
		return pc.Close()
	})
	dc.OnOpen(func() { close(p.ready) })
	dc.OnClose(func() { cancel(ErrClosed) })
	dc.OnError(func(err error) { cancel(fmt.Errorf("workspace review data channel: %w", err)) })
	pc.OnConnectionStateChange(func(state webrtc.PeerConnectionState) {
		switch state {
		case webrtc.PeerConnectionStateFailed, webrtc.PeerConnectionStateClosed:
			cancel(ErrClosed)
		}
	})
	context.AfterFunc(lifetime, func() { p.closePC() })
	return p, nil
}

// Close ends the peer and cancels any active operation.
func (p *peer) Close() error {
	p.cancel(ErrClosed)
	return p.closePC()
}

// Done closes when the peer can no longer accept or return metadata.
func (p *peer) Done() <-chan struct{} { return p.ctx.Done() }

func (p *peer) closedError() error {
	cause := context.Cause(p.ctx)
	if errors.Is(cause, ErrClosed) || errors.Is(cause, ErrProtocol) {
		return cause
	}
	return errors.Join(ErrClosed, cause)
}

func (p *peer) gather(description webrtc.SessionDescription) (webrtc.SessionDescription, error) {
	ctx, cancel := context.WithTimeout(p.ctx, handshakeTimeout)
	defer cancel()
	return peerice.Gather(ctx, p.pc, description)
}

func (p *peer) send(frame []byte) error {
	if p.ctx.Err() != nil {
		return p.closedError()
	}
	if p.dc.BufferedAmount() > p.maxBuffered {
		return fmt.Errorf("%w: workspace review send buffer full", ErrProtocol)
	}
	if err := p.dc.SendText(string(frame)); err != nil {
		return fmt.Errorf("send workspace review frame: %w", err)
	}
	return nil
}
