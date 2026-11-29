package handler

import (
	"net"
	"sync/atomic"
	"testing"

	"github.com/multica-ai/multica/server/internal/mirror"
	"github.com/pion/turn/v5"
	"github.com/stretchr/testify/require"
)

type handoffTURNSocket struct {
	net.PacketConn
	received atomic.Int64
	sent     atomic.Int64
}

func (s *handoffTURNSocket) ReadFrom(p []byte) (int, net.Addr, error) {
	n, addr, err := s.PacketConn.ReadFrom(p)
	s.received.Add(int64(n))
	return n, addr, err
}

func (s *handoffTURNSocket) WriteTo(p []byte, addr net.Addr) (int, error) {
	n, err := s.PacketConn.WriteTo(p, addr)
	s.sent.Add(int64(n))
	return n, err
}

func configureHandoffTURN(t *testing.T, h *Handler, policy string) *handoffTURNSocket {
	t.Helper()
	if policy == "" {
		return nil
	}
	listener, err := net.ListenPacket("udp4", "127.0.0.1:0")
	require.NoError(t, err)
	t.Cleanup(func() { _ = listener.Close() })
	socket := &handoffTURNSocket{PacketConn: listener}
	const realm, username, password = "handoff-http-test", "fixture-user", "fixture-password"
	server, err := turn.NewServer(turn.ServerConfig{
		Realm: realm,
		AuthHandler: func(request *turn.RequestAttributes) (string, []byte, bool) {
			if request.Username != username || request.Realm != realm {
				return "", nil, false
			}
			return username, turn.GenerateAuthKey(username, realm, password), true
		},
		PacketConnConfigs: []turn.PacketConnConfig{{
			PacketConn: socket,
			RelayAddressGenerator: &turn.RelayAddressGeneratorStatic{
				RelayAddress: net.IPv4(127, 0, 0, 1), Address: "127.0.0.1",
			},
		}},
	})
	require.NoError(t, err)
	t.Cleanup(func() { _ = server.Close() })
	h.cfg.MirrorICE = mirror.ICEPlan{
		TURNConfigured:  true,
		TransportPolicy: policy,
		ICEServers: []mirror.ICEServer{{
			URLs:     []string{"turn:" + listener.LocalAddr().String() + "?transport=udp"},
			Username: username, Credential: password,
		}},
	}
	return socket
}

func verifyHandoffTURNBytes(t *testing.T, wire *handoffTURNSocket, policy string, payload int64) {
	t.Helper()
	if wire == nil {
		return
	}
	rx, tx := wire.received.Load(), wire.sent.Load()
	t.Logf("ICE policy=%s payload=%d bytes; TURN input=%d output=%d UDP bytes including signaling probes", policy, payload, rx, tx)
	if policy == mirror.NetworkTransportPolicyRelay {
		require.Greater(t, min(rx, tx), payload, "forced relay must carry the payload in both directions through its socket")
	} else {
		require.Positive(t, rx, "configured TURN must be contacted during candidate gathering")
		require.Less(t, max(rx, tx), payload/10, "the payload should bypass TURN when direct candidates are viable")
	}
}
