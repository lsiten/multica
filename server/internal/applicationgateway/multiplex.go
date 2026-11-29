package applicationgateway

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"net"
	"sync"
	"time"

	"github.com/gorilla/websocket"
	"github.com/hashicorp/yamux"
	"github.com/multica-ai/multica/server/pkg/protocol"
)

const MultiplexProtocol = "multica-application-mux-v1"

const (
	maxRuntimeStreams   = 128
	muxHandshakeTimeout = 5 * time.Second
	maxMuxRequestSize   = 64 << 10
)

const (
	MuxReady byte = iota
	MuxOriginUnavailable
	MuxRejected
	MuxBusy
)

var (
	ErrOriginUnavailable = errors.New("application origin is unreachable")
	ErrStreamRejected    = errors.New("application runtime rejected the stream")
)

func multiplexConfig(connection *websocket.Conn) (*Stream, *yamux.Config) {
	config := yamux.DefaultConfig()
	config.AcceptBacklog = maxRuntimeStreams
	config.StreamOpenTimeout = muxHandshakeTimeout
	config.StreamCloseTimeout = muxHandshakeTimeout
	config.KeepAliveInterval = 15 * time.Second
	config.LogOutput = io.Discard
	carrier := NewStream(connection, nil)
	carrier.writeTimeout = config.ConnectionWriteTimeout
	return carrier, config
}

func newMultiplexServer(connection *websocket.Conn) (*yamux.Session, error) {
	carrier, config := multiplexConfig(connection)
	return yamux.Server(carrier, config)
}

func NewMultiplexRuntime(connection *websocket.Conn) (*yamux.Session, error) {
	carrier, config := multiplexConfig(connection)
	return yamux.Client(carrier, config)
}

func AcceptMultiplexStream(ctx context.Context, session *yamux.Session) (net.Conn, error) {
	stream, err := session.AcceptStreamWithContext(ctx)
	if err != nil {
		return nil, err
	}
	return &multiplexStream{Conn: stream}, nil
}

func ReadMultiplexRequest(stream net.Conn) (protocol.ApplicationTunnelRequest, error) {
	var request protocol.ApplicationTunnelRequest
	var size uint32
	if err := binary.Read(stream, binary.BigEndian, &size); err != nil {
		return request, err
	}
	if size == 0 || size > maxMuxRequestSize {
		return request, ErrStreamRejected
	}
	data := make([]byte, size)
	if _, err := io.ReadFull(stream, data); err != nil {
		return request, err
	}
	if err := json.Unmarshal(data, &request); err != nil {
		return request, err
	}
	return request, nil
}

func WriteMultiplexResult(stream net.Conn, status byte, originDial time.Duration) error {
	var response [5]byte
	response[0] = status
	binary.BigEndian.PutUint32(response[1:], uint32(originDial.Microseconds()))
	_, err := stream.Write(response[:])
	return err
}

// multiplexStream closes both local directions even though yamux Close sends
// a FIN and by itself leaves the read half usable.
type multiplexStream struct {
	net.Conn
	once    sync.Once
	onClose func()
}

func (s *multiplexStream) Close() error {
	var err error
	s.once.Do(func() {
		if s.onClose != nil {
			defer s.onClose()
		}
		err = errors.Join(s.Conn.SetDeadline(time.Now()), s.Conn.Close())
	})
	return err
}

func openMultiplexStream(ctx context.Context, session *yamux.Session, request protocol.ApplicationTunnelRequest, onClose func()) (net.Conn, time.Duration, error) {
	raw, err := session.OpenStream()
	if err != nil {
		return nil, 0, ErrOffline
	}
	stream := &multiplexStream{Conn: raw, onClose: onClose}
	stop := context.AfterFunc(ctx, func() { stream.Close() })
	originDial, err := sendMultiplexRequest(stream, request)
	if err != nil {
		stop()
		stream.Close()
		return nil, originDial, err
	}
	if !stop() {
		stream.Close()
		return nil, originDial, ctx.Err()
	}
	return stream, originDial, nil
}

func sendMultiplexRequest(stream net.Conn, request protocol.ApplicationTunnelRequest) (time.Duration, error) {
	if err := stream.SetDeadline(time.Now().Add(muxHandshakeTimeout)); err != nil {
		return 0, err
	}
	data, err := json.Marshal(request)
	if err != nil {
		return 0, err
	}
	if len(data) > maxMuxRequestSize {
		return 0, ErrStreamRejected
	}
	frame := binary.BigEndian.AppendUint32(make([]byte, 0, 4+len(data)), uint32(len(data)))
	if _, err := stream.Write(append(frame, data...)); err != nil {
		return 0, err
	}
	var result [5]byte
	if _, err := io.ReadFull(stream, result[:]); err != nil {
		return 0, err
	}
	originDial := time.Duration(binary.BigEndian.Uint32(result[1:])) * time.Microsecond
	switch result[0] {
	case MuxReady:
		return originDial, stream.SetDeadline(time.Time{})
	case MuxOriginUnavailable:
		return originDial, ErrOriginUnavailable
	case MuxBusy:
		return 0, ErrOverloaded
	default:
		return 0, ErrStreamRejected
	}
}
