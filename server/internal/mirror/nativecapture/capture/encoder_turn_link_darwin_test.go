//go:build darwin && cgo && nativeintegration

package capture

import (
	"net"
	"slices"
	"sync/atomic"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/mirror"
)

const (
	mirrorTURNBytesPerSecond = 5 << 19
	mirrorTURNPropagation    = 20 * time.Millisecond
	mirrorTURNQueuePackets   = 192
)

type mirrorTURNPacket struct {
	payload []byte
	address net.Addr
	ready   time.Time
}

type mirrorTURNBottleneck struct {
	net.PacketConn
	queue   chan mirrorTURNPacket
	stop    chan struct{}
	exited  chan struct{}
	dropped atomic.Uint64
	waitNS  atomic.Int64
	errors  atomic.Uint64
}

func newConstrainedMirrorTURN(t *testing.T) (mirror.ICEConfig, *idleMirrorTURNWire, *mirrorTURNBottleneck) {
	t.Helper()
	var link *mirrorTURNBottleneck
	ice, wire := openIdleMirrorTURN(t, func(wire *idleMirrorTURNWire) net.PacketConn {
		link = &mirrorTURNBottleneck{
			PacketConn: wire, queue: make(chan mirrorTURNPacket, mirrorTURNQueuePackets),
			stop: make(chan struct{}), exited: make(chan struct{}),
		}
		go link.forward()
		t.Cleanup(func() {
			close(link.stop)
			<-link.exited
		})
		return link
	})
	return ice, wire, link
}

func (l *mirrorTURNBottleneck) WriteTo(p []byte, addr net.Addr) (int, error) {
	packet := mirrorTURNPacket{payload: slices.Clone(p), address: addr, ready: time.Now().Add(mirrorTURNPropagation)}
	select {
	case <-l.stop:
		return 0, net.ErrClosed
	case l.queue <- packet:
	default:
		l.dropped.Add(1)
	}
	// Network drops occur after the TURN server has written the datagram.
	return len(p), nil
}

func (l *mirrorTURNBottleneck) forward() {
	defer close(l.exited)
	const tickInterval = 2 * time.Millisecond
	ticker := time.NewTicker(tickInterval)
	defer ticker.Stop()

	last := time.Now()
	var budget int
	var pending mirrorTURNPacket
	for {
		select {
		case <-l.stop:
			return
		case now := <-ticker.C:
			budget = min(mirrorTURNBytesPerSecond/100, budget+int(now.Sub(last)*mirrorTURNBytesPerSecond/time.Second))
			last = now
			for {
				if pending.payload == nil {
					select {
					case pending = <-l.queue:
					default:
					}
				}
				if pending.payload == nil || pending.ready.After(now) || len(pending.payload) > budget {
					break
				}
				budget -= len(pending.payload)
				wait := int64(now.Sub(pending.ready))
				if wait > l.waitNS.Load() {
					l.waitNS.Store(wait)
				}
				if _, err := l.PacketConn.WriteTo(pending.payload, pending.address); err != nil {
					l.errors.Add(1)
				}
				pending = mirrorTURNPacket{}
			}
		}
	}
}
