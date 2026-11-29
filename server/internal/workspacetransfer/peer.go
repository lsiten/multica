// Package workspacetransfer streams binary payloads between peers. Callers must
// authorize the transfer and exchange SDP over authenticated signaling.
package workspacetransfer

import (
	"context"
	"errors"
	"fmt"
	"io"
	"sync"
	"time"

	"github.com/multica-ai/multica/server/internal/peerice"
	"github.com/pion/webrtc/v4"
)

const (
	channelLabel      = "workspace-transfer-v1"
	handshakeTimeout  = 15 * time.Second
	relaySendBudget   = 64 * 1024
	relaySendLowWater = relaySendBudget - frameSize
)

var (
	ErrClosed   = errors.New("workspace transfer peer closed")
	ErrBusy     = errors.New("workspace transfer already running on peer")
	ErrProtocol = errors.New("invalid workspace transfer frame")
)

type packetChannel interface {
	io.Writer
	ReadDataChannel([]byte) (int, bool, error)
}

type peer struct {
	pc         *webrtc.PeerConnection
	dc         *webrtc.DataChannel
	channel    packetChannel
	openErr    error
	ready      chan struct{}
	closed     chan struct{}
	drained    chan struct{}
	startClose func()
	closeDone  chan struct{}
	closeErr   error
	transfer   sync.Mutex
	frameMask  byte
}

// Sender is the offerer and sends one payload at a time.
type Sender struct{ *peer }

// Receiver is the answerer and receives one payload at a time.
type Receiver struct{ *peer }

func (s *Sender) usesRelay() bool {
	pair, err := s.pc.SCTP().Transport().ICETransport().GetSelectedCandidatePair()
	return err == nil && pair != nil && (pair.Local.Typ == webrtc.ICECandidateTypeRelay || pair.Remote.Typ == webrtc.ICECandidateTypeRelay)
}

func (s *Sender) waitForRelaySendBudget(ctx context.Context, size int) error {
	// Released SCTP bytes restore the budget. Bound relayed file bursts on
	// the path shared with latency-sensitive traffic such as mirror RTP.
	for s.dc.BufferedAmount()+uint64(size) > relaySendBudget {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-s.closed:
			return ErrClosed
		case <-s.drained:
		}
	}
	return nil
}

// NewOffer creates a sender and gathers its offer. Close the sender
// if the signaling exchange is abandoned.
func NewOffer(ctx context.Context, config webrtc.Configuration) (*Sender, webrtc.SessionDescription, error) {
	return newOffer(ctx, config, 0)
}

// NewFolderOffer creates a sender for folder archive frames.
func NewFolderOffer(ctx context.Context, config webrtc.Configuration) (*Sender, webrtc.SessionDescription, error) {
	return newOffer(ctx, config, folderFrameMask)
}

func newOffer(ctx context.Context, config webrtc.Configuration, frameMask byte) (*Sender, webrtc.SessionDescription, error) {
	p, err := newPeer(ctx, config, frameMask)
	if err != nil {
		return nil, webrtc.SessionDescription{}, err
	}
	offer, err := p.pc.CreateOffer(nil)
	if err != nil {
		return nil, webrtc.SessionDescription{}, errors.Join(fmt.Errorf("create transfer offer: %w", err), p.Close())
	}
	offer, err = p.gather(ctx, offer)
	if err != nil {
		return nil, webrtc.SessionDescription{}, errors.Join(err, p.Close())
	}
	return &Sender{p}, offer, nil
}

// NewAnswer creates a receiver and gathers its answer. Close the
// receiver if the signaling exchange is abandoned.
func NewAnswer(ctx context.Context, config webrtc.Configuration, offer webrtc.SessionDescription) (*Receiver, webrtc.SessionDescription, error) {
	return newAnswer(ctx, config, offer, 0)
}

// NewFolderAnswer creates a receiver for folder archive frames.
func NewFolderAnswer(ctx context.Context, config webrtc.Configuration, offer webrtc.SessionDescription) (*Receiver, webrtc.SessionDescription, error) {
	return newAnswer(ctx, config, offer, folderFrameMask)
}

func newAnswer(ctx context.Context, config webrtc.Configuration, offer webrtc.SessionDescription, frameMask byte) (*Receiver, webrtc.SessionDescription, error) {
	p, err := newPeer(ctx, config, frameMask)
	if err != nil {
		return nil, webrtc.SessionDescription{}, err
	}
	if err := p.pc.SetRemoteDescription(offer); err != nil {
		return nil, webrtc.SessionDescription{}, errors.Join(fmt.Errorf("apply transfer offer: %w", err), p.Close())
	}
	answer, err := p.pc.CreateAnswer(nil)
	if err != nil {
		return nil, webrtc.SessionDescription{}, errors.Join(fmt.Errorf("create transfer answer: %w", err), p.Close())
	}
	answer, err = p.gather(ctx, answer)
	if err != nil {
		return nil, webrtc.SessionDescription{}, errors.Join(err, p.Close())
	}
	return &Receiver{p}, answer, nil
}

// ApplyAnswer completes signaling and waits for the sender's data channel.
func (s *Sender) ApplyAnswer(ctx context.Context, answer webrtc.SessionDescription) (err error) {
	ctx, cancel := context.WithTimeout(ctx, handshakeTimeout)
	defer cancel()
	defer func() {
		if err != nil {
			err = errors.Join(err, s.closeWithin(ctx))
		}
	}()
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := s.pc.SetRemoteDescription(answer); err != nil {
		return fmt.Errorf("apply transfer answer: %w", err)
	}
	return s.waitOpen(ctx)
}

func newPeer(ctx context.Context, config webrtc.Configuration, frameMask byte) (*peer, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	var settings webrtc.SettingEngine
	if config.ICETransportPolicy == webrtc.ICETransportPolicyRelay {
		// The relay-only policy leaves no direct candidate to wait for.
		settings.SetRelayAcceptanceMinWait(0)
	}
	settings.DetachDataChannels()
	settings.EnableDataChannelBlockWrite(true)
	settings.SetSCTPMaxReceiveBufferSize(512 * 1024)
	settings.SetSCTPMaxMessageSize(frameSize)
	pc, err := webrtc.NewAPI(webrtc.WithSettingEngine(settings)).NewPeerConnection(config)
	if err != nil {
		return nil, fmt.Errorf("create transfer peer: %w", err)
	}
	p := &peer{pc: pc, ready: make(chan struct{}), closed: make(chan struct{}), drained: make(chan struct{}, 1),
		closeDone: make(chan struct{}), frameMask: frameMask}
	p.startClose = sync.OnceFunc(func() {
		close(p.closed)
		go func() {
			p.closeErr = pc.Close()
			close(p.closeDone)
		}()
	})
	pc.OnConnectionStateChange(func(state webrtc.PeerConnectionState) {
		if state == webrtc.PeerConnectionStateFailed {
			p.startClose()
		}
	})
	negotiated, ordered, id := true, true, uint16(0)
	dc, err := pc.CreateDataChannel(channelLabel, &webrtc.DataChannelInit{Negotiated: &negotiated, Ordered: &ordered, ID: &id})
	if err != nil {
		return nil, errors.Join(fmt.Errorf("create transfer data channel: %w", err), p.Close())
	}
	p.dc = dc
	dc.OnBufferedAmountLow(func() {
		select {
		case p.drained <- struct{}{}:
		default:
		}
	})
	dc.OnOpen(func() {
		p.channel, p.openErr = dc.Detach()
		close(p.ready)
	})
	return p, nil
}

// Close abandons the peer and waits for transport resources to close.
func (p *peer) Close() error {
	p.startClose()
	<-p.closeDone
	return p.closeErr
}

func (p *peer) closeWithin(ctx context.Context) error {
	p.startClose()
	select {
	case <-p.closeDone:
		return p.closeErr
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (p *peer) gather(ctx context.Context, description webrtc.SessionDescription) (webrtc.SessionDescription, error) {
	ctx, cancel := context.WithTimeout(ctx, handshakeTimeout)
	defer cancel()
	return peerice.Gather(ctx, p.pc, description)
}

func (p *peer) waitOpen(ctx context.Context) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-p.closed:
		return ErrClosed
	case <-p.ready:
		if p.openErr != nil {
			return fmt.Errorf("open transfer data channel: %w", p.openErr)
		}
		return ctx.Err()
	}
}
