package daemon

import (
	"bytes"
	"context"
	"crypto/sha256"
	"io"
	"net"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/daemon/workspacefiles"
	"github.com/multica-ai/multica/server/internal/mirror"
	"github.com/multica-ai/multica/server/internal/workspacetransfer"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/pion/turn/v5"
	"github.com/pion/webrtc/v4"
	"github.com/stretchr/testify/require"
)

func TestWorkspaceReceiveDuringTURNInterruption(t *testing.T) {
	if !workspacefiles.SupportsHandoff() {
		t.Skip("platform does not support anchored workspace handoff")
	}
	relay := workspaceDownloadTestRelay(t)
	content := bytes.Repeat([]byte{0, 0xff, 0x93, 0xca, 0x11}, 600_000)
	manifest := workspacetransfer.Manifest{Size: int64(len(content)), SHA256: sha256.Sum256(content)}
	const firstChunk = 2 << 20
	for _, tc := range []struct {
		name   string
		cancel bool
	}{
		{name: "resumes on the original peer"},
		{name: "cancels without publishing partial bytes", cancel: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ice, wire := interruptibleWorkspaceTURN(t)
			ctx, stop := context.WithTimeout(t.Context(), 20*time.Second)
			defer stop()
			sender, offer, err := workspacetransfer.NewOffer(ctx, mirror.ICEConfigFromProtocol(ice).Pion())
			require.NoError(t, err)
			defer sender.Close()

			root := t.TempDir()
			command := receiveTestOffer(root, offer, manifest)
			command.WorkspaceTransferReceive.ICE = &ice
			command.WorkspaceTransferReceive.Windowed = true
			created := relay(command)
			require.Empty(t, created.Error)
			answer := created.WorkspaceTransferReceive
			require.NotNil(t, answer)
			require.NotNil(t, answer.SDP)
			require.True(t, answer.Windowed)
			require.NoError(t, sender.ApplyAnswer(ctx, webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: answer.SDP.SDP}))

			command.Action = protocol.WorkspaceTransferReceiveStatus
			command.WorkspaceTransferReceive = &protocol.WorkspaceTransferReceiveCommand{SessionID: answer.SessionID}
			suffix, release := io.Pipe()
			defer suffix.Close()
			defer release.Close()
			sent := make(chan error, 1)
			go func() {
				sent <- sender.SendWindowed(ctx, workspacetransfer.Source{
					Manifest: manifest, Reader: io.MultiReader(bytes.NewReader(content[:firstChunk]), suffix),
				})
			}()
			receiveProgress := func() int64 {
				status := relay(command).WorkspaceTransferReceive
				if status == nil || status.Progress == nil {
					return -1
				}
				return status.Progress.ReceivedBytes
			}
			require.Eventually(t, func() bool { return receiveProgress() == firstChunk }, 4*time.Second, 25*time.Millisecond)
			target := filepath.Join(root, "destination.bin")
			require.NoFileExists(t, target)
			turnBefore := wire.forwarded.Load()
			wire.interrupted.Store(true)
			go func() {
				_, err := release.Write(content[firstChunk:])
				_ = release.CloseWithError(err)
			}()
			require.Eventually(t, func() bool { return wire.dropped.Load() > 0 }, 4*time.Second, 25*time.Millisecond)
			require.EqualValues(t, firstChunk, receiveProgress())
			require.NoFileExists(t, target)

			want := protocol.WorkspaceTransferReceivePublished
			if tc.cancel {
				want = protocol.WorkspaceTransferReceiveCanceled
				cancel := command
				cancel.Action = protocol.WorkspaceTransferReceiveCancel
				canceled := relay(cancel)
				require.Empty(t, canceled.Error)
				require.NotNil(t, canceled.WorkspaceTransferReceive)
				require.Equal(t, want, canceled.WorkspaceTransferReceive.State)
				stop()
			} else {
				select {
				case <-time.After(2 * time.Second):
				case <-ctx.Done():
					t.Fatal("transfer timed out during TURN interruption")
				}
				require.EqualValues(t, firstChunk, receiveProgress())
				require.NoFileExists(t, target)
			}
			wire.interrupted.Store(false)
			select {
			case err := <-sent:
				if tc.cancel {
					require.Error(t, err)
				} else {
					require.NoError(t, err)
				}
			case <-time.After(8 * time.Second):
				t.Fatal("sender did not settle")
			}
			require.Eventually(t, func() bool {
				status := relay(command).WorkspaceTransferReceive
				return status != nil && status.SessionID == answer.SessionID && status.State == want
			}, 4*time.Second, 25*time.Millisecond)
			entries, err := os.ReadDir(filepath.Join(root, ".multica", "workspace-handoff"))
			require.NoError(t, err)
			require.Empty(t, entries)
			var published int
			if tc.cancel {
				require.NoFileExists(t, target)
			} else {
				publishedData, err := os.ReadFile(target)
				require.NoError(t, err)
				require.Equal(t, manifest.SHA256, sha256.Sum256(publishedData))
				published = len(publishedData)
				require.Greater(t, wire.forwarded.Load()-turnBefore, manifest.Size-firstChunk)
			}
			t.Logf("TURN discarded %d datagrams, forwarded %d UDP bytes after the first %d staged bytes, terminal state=%s, published bytes=%d",
				wire.dropped.Load(), wire.forwarded.Load()-turnBefore, firstChunk, want, published)
		})
	}
}

type workspaceTURNPacketConn struct {
	net.PacketConn
	interrupted atomic.Bool
	dropped     atomic.Int64
	forwarded   atomic.Int64
}

func (c *workspaceTURNPacketConn) ReadFrom(p []byte) (int, net.Addr, error) {
	for {
		n, addr, err := c.PacketConn.ReadFrom(p)
		if err != nil || !c.interrupted.Load() {
			return n, addr, err
		}
		c.dropped.Add(1)
	}
}

func (c *workspaceTURNPacketConn) WriteTo(p []byte, addr net.Addr) (int, error) {
	if c.interrupted.Load() {
		c.dropped.Add(1)
		return len(p), nil
	}
	n, err := c.PacketConn.WriteTo(p, addr)
	c.forwarded.Add(int64(n))
	return n, err
}

func interruptibleWorkspaceTURN(t *testing.T) (protocol.MirrorICEConfig, *workspaceTURNPacketConn) {
	t.Helper()
	listener, err := net.ListenPacket("udp4", "127.0.0.1:0")
	require.NoError(t, err)
	t.Cleanup(func() { _ = listener.Close() })
	wire := &workspaceTURNPacketConn{PacketConn: listener}
	const realm, user, password = "handoff-test", "fixture-user", "fixture-password"
	server, err := turn.NewServer(turn.ServerConfig{
		Realm: realm,
		AuthHandler: func(request *turn.RequestAttributes) (string, []byte, bool) {
			if request.Username != user || request.Realm != realm {
				return "", nil, false
			}
			return user, turn.GenerateAuthKey(user, realm, password), true
		},
		PacketConnConfigs: []turn.PacketConnConfig{{
			PacketConn: wire,
			RelayAddressGenerator: &turn.RelayAddressGeneratorStatic{
				RelayAddress: net.IPv4(127, 0, 0, 1), Address: "127.0.0.1",
			},
		}},
	})
	require.NoError(t, err)
	t.Cleanup(func() { _ = server.Close() })
	return protocol.MirrorICEConfig{
		TURNConfigured: true, ICETransportPolicy: "relay",
		ICEServers: []protocol.MirrorICEServer{{URLs: []string{"turn:" + listener.LocalAddr().String() + "?transport=udp"}, Username: user, Credential: password}},
	}, wire
}
