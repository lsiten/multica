package workspacereviewpeer

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"

	"github.com/pion/webrtc/v4"
)

// Handler returns a bounded JSON object for an authorized read.
// Bind account, workspace, runtime, and resource scope when creating the peer.
// Check resource access and honor ctx in all work performed by the handler.
type Handler func(ctx context.Context, request Request) (json.RawMessage, error)

// Server answers an offer and serves one read at a time per negotiated lane.
type Server struct {
	*peer
	handler       Handler
	parallelReads bool
	mu            sync.Mutex
	lastID        uint32
	pending       [2]pendingRead
}

type pendingRead struct {
	id     uint32
	cancel context.CancelCauseFunc
}

const cancelReadOperation Operation = "cancel"

var errReadCanceled = errors.New("workspace review read canceled")

// NewAnswer starts a server peer. Cancel ctx when its authorization expires or
// is revoked. Close the server if signaling is abandoned.
func NewAnswer(ctx context.Context, config webrtc.Configuration, offer webrtc.SessionDescription, parallelReads bool, handler Handler) (*Server, webrtc.SessionDescription, error) {
	if handler == nil {
		return nil, webrtc.SessionDescription{}, ErrBadRequest
	}
	p, err := newPeer(ctx, config)
	if err != nil {
		return nil, webrtc.SessionDescription{}, err
	}
	server := &Server{peer: p, handler: handler, parallelReads: parallelReads}
	if parallelReads {
		p.maxBuffered = 2 * MaxResponseBytes
	}
	p.dc.OnMessage(server.receive)
	if err := p.pc.SetRemoteDescription(offer); err != nil {
		return nil, webrtc.SessionDescription{}, errors.Join(fmt.Errorf("apply workspace review offer: %w", err), p.Close())
	}
	answer, err := p.pc.CreateAnswer(nil)
	if err != nil {
		return nil, webrtc.SessionDescription{}, errors.Join(fmt.Errorf("create workspace review answer: %w", err), p.Close())
	}
	answer, err = p.gather(answer)
	if err != nil {
		return nil, webrtc.SessionDescription{}, errors.Join(err, p.Close())
	}
	return server, answer, nil
}

func (s *Server) receive(message webrtc.DataChannelMessage) {
	var frame requestFrame
	if err := decodeFrame(message, MaxRequestBytes, &frame); err != nil {
		s.cancel(err)
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.ctx.Err() != nil {
		return
	}
	if frame.Operation == cancelReadOperation {
		if frame.ID == 0 || frame.ID > s.lastID || frame.Request != (Request{Operation: cancelReadOperation}) {
			s.cancel(ErrProtocol)
			return
		}
		for _, pending := range s.pending {
			if pending.id == frame.ID {
				pending.cancel(errReadCanceled)
				break
			}
		}
		return
	}
	lane := 0
	if s.parallelReads && strings.HasPrefix(string(frame.Operation), "git.") {
		lane = 1
	}
	if frame.ID <= s.lastID || s.pending[lane].id != 0 {
		s.cancel(ErrProtocol)
		return
	}
	s.lastID = frame.ID
	deadline, stop := context.WithTimeout(s.ctx, operationTimeout)
	ctx, cancel := context.WithCancelCause(deadline)
	s.pending[lane] = pendingRead{id: frame.ID, cancel: cancel}
	go s.respond(ctx, deadline, stop, lane, frame)
}

func (s *Server) respond(ctx, deadline context.Context, cancelTimeout context.CancelFunc, lane int, frame requestFrame) {
	defer cancelTimeout()
	stop := context.AfterFunc(deadline, func() { s.cancel(context.Cause(deadline)) })
	defer stop()

	result := s.handle(ctx, frame)
	if deadline.Err() != nil {
		return
	}
	if errors.Is(context.Cause(ctx), errReadCanceled) {
		result = responseFrame{ID: frame.ID, Error: failed}
	}
	reply, err := encodeReply(result, frame.Operation)
	if err != nil {
		s.cancel(fmt.Errorf("encode workspace review reply: %w", err))
		return
	}
	if len(reply) > MaxResponseBytes {
		reply, err = json.Marshal(responseFrame{ID: frame.ID, Error: tooLarge})
		if err != nil {
			s.cancel(fmt.Errorf("encode workspace review size error: %w", err))
			return
		}
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if deadline.Err() != nil {
		return
	}
	// Keep the admission lock until the response is sent so a client that
	// immediately sends its next request sees the previous operation complete.
	if err := s.send(reply); err != nil {
		s.cancel(err)
		return
	}
	s.pending[lane] = pendingRead{}
}

func encodeReply(result responseFrame, operation Operation) ([]byte, error) {
	if operation != FileSearch {
		return json.Marshal(result)
	}
	var body bytes.Buffer
	encoder := json.NewEncoder(&body)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(result); err != nil {
		return nil, err
	}
	return bytes.TrimSpace(body.Bytes()), nil
}

func (s *Server) handle(ctx context.Context, frame requestFrame) responseFrame {
	if err := frame.Request.validate(); err != nil {
		return responseFrame{ID: frame.ID, Error: badRequest}
	}
	if ctx.Err() != nil {
		return responseFrame{ID: frame.ID, Error: failed}
	}
	result, err := s.handler(ctx, frame.Request)
	switch {
	case errors.Is(err, ErrTooLarge):
		return responseFrame{ID: frame.ID, Error: tooLarge}
	case err != nil:
		return responseFrame{ID: frame.ID, Error: failed}
	case len(result) > MaxResponseBytes:
		return responseFrame{ID: frame.ID, Error: tooLarge}
	case !validResult(result):
		return responseFrame{ID: frame.ID, Error: failed}
	default:
		return responseFrame{ID: frame.ID, Result: result}
	}
}
