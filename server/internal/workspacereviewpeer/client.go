package workspacereviewpeer

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"sync"

	"github.com/pion/webrtc/v4"
)

// Client offers a peer and sends one read request at a time.
type Client struct {
	*peer
	mu      sync.Mutex
	nextID  uint32
	pending *pendingCall
}

type pendingCall struct {
	id        uint32
	reply     chan responseFrame
	delivered bool
}

// NewOffer starts a client peer. The context owns the peer's lifetime; retain
// it across calls and close the peer if signaling is abandoned.
func NewOffer(ctx context.Context, config webrtc.Configuration) (*Client, webrtc.SessionDescription, error) {
	p, err := newPeer(ctx, config)
	if err != nil {
		return nil, webrtc.SessionDescription{}, err
	}
	client := &Client{peer: p}
	p.dc.OnMessage(client.receive)
	offer, err := p.pc.CreateOffer(nil)
	if err != nil {
		return nil, webrtc.SessionDescription{}, errors.Join(fmt.Errorf("create workspace review offer: %w", err), p.Close())
	}
	offer, err = p.gather(offer)
	if err != nil {
		return nil, webrtc.SessionDescription{}, errors.Join(err, p.Close())
	}
	return client, offer, nil
}

// ApplyAnswer completes signaling and waits for the channel. A failed or
// canceled handshake closes the peer.
func (c *Client) ApplyAnswer(ctx context.Context, answer webrtc.SessionDescription) (err error) {
	ctx, cancel := context.WithTimeout(ctx, handshakeTimeout)
	defer cancel()
	defer func() {
		if err != nil {
			err = errors.Join(err, c.Close())
		}
	}()
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := c.pc.SetRemoteDescription(answer); err != nil {
		return fmt.Errorf("apply workspace review answer: %w", err)
	}
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-c.Done():
		return c.closedError()
	case <-c.ready:
		if c.ctx.Err() != nil {
			return c.closedError()
		}
		return ctx.Err()
	}
}

// Call returns a bounded JSON object or a stable operation error. Canceling
// a sent request closes the peer. An already-canceled call leaves it open.
func (c *Client) Call(ctx context.Context, request Request) (json.RawMessage, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if c.ctx.Err() != nil {
		return nil, c.closedError()
	}
	if err := request.validate(); err != nil {
		return nil, err
	}
	pending, err := c.beginCall()
	if err != nil {
		return nil, err
	}
	defer func() {
		c.mu.Lock()
		c.pending = nil
		c.mu.Unlock()
	}()
	packet, err := json.Marshal(requestFrame{ID: pending.id, Request: request})
	if err != nil {
		return nil, fmt.Errorf("encode workspace review request: %w", err)
	}
	if len(packet) > MaxRequestBytes {
		return nil, ErrBadRequest
	}
	ctx, cancel := context.WithTimeout(ctx, operationTimeout)
	defer cancel()
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if err := c.send(packet); err != nil {
		return nil, errors.Join(err, c.Close())
	}
	select {
	case <-ctx.Done():
		return nil, errors.Join(ctx.Err(), c.Close())
	case <-c.Done():
		return nil, c.closedError()
	case reply := <-pending.reply:
		if err := ctx.Err(); err != nil {
			return nil, errors.Join(err, c.Close())
		}
		if c.ctx.Err() != nil {
			return nil, c.closedError()
		}
		return reply.Result, reply.operationError()
	}
}

func (c *Client) beginCall() (*pendingCall, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.pending != nil {
		return nil, ErrBusy
	}
	if c.nextID == math.MaxUint32 {
		c.cancel(ErrClosed)
		return nil, ErrClosed
	}
	c.nextID++
	c.pending = &pendingCall{id: c.nextID, reply: make(chan responseFrame, 1)}
	return c.pending, nil
}

func (c *Client) receive(message webrtc.DataChannelMessage) {
	var reply responseFrame
	if err := decodeFrame(message, MaxResponseBytes, &reply); err != nil {
		c.cancel(err)
		return
	}
	if errors.Is(reply.operationError(), ErrProtocol) {
		c.cancel(ErrProtocol)
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.pending == nil || c.pending.delivered || c.pending.id != reply.ID {
		c.cancel(ErrProtocol)
		return
	}
	c.pending.delivered = true
	c.pending.reply <- reply
}
