package daemon

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/multica-ai/multica/server/internal/mirror"
	"github.com/multica-ai/multica/server/pkg/protocol"
	"github.com/pion/webrtc/v4"
)

func TestWorkspaceDownloadWindowedOfferControlsEnvironmentChildSender(t *testing.T) {
	t.Run("direct_completion", func(t *testing.T) { verifyWorkspaceDownloadWindowedSender(t, false) })
	t.Run("TURN_cancel_at_unacknowledged_window", func(t *testing.T) { verifyWorkspaceDownloadWindowedSender(t, true) })
}

func verifyWorkspaceDownloadWindowedSender(t *testing.T, cancelDuringTURN bool) {
	t.Helper()
	const boundary = 2 << 20
	payload := bytes.Repeat([]byte{0x00, 0x53, 0xf8, 0x17}, boundary/4+19)
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "payload.bin"), payload, 0o600); err != nil {
		t.Fatal(err)
	}
	send := workspaceDownloadTestRelay(t)
	command := protocol.LocalReviewCommand{
		ID: "download", ClaimToken: "claim", Action: protocol.WorkspaceTransferOffer,
		WorkspaceID: "ws-leader", RuntimeID: "rt-leader", ProjectResourceID: "resource", ActorID: "actor",
		FileID: "file", Path: root, DirectoryRoot: root, RelativePath: "payload.bin",
		WorkspaceTransfer: &protocol.WorkspaceTransferCommand{Windowed: true},
	}
	var configuration webrtc.Configuration
	var wire *workspaceTURNPacketConn
	if cancelDuringTURN {
		ice, socket := interruptibleWorkspaceTURN(t)
		wire = socket
		configuration = mirror.ICEConfigFromProtocol(ice).Pion()
		command.WorkspaceTransfer.ICE = &ice
	}
	result := send(command)
	offer := result.WorkspaceTransfer
	digest := sha256.Sum256(payload)
	if result.Error != "" || offer == nil || !offer.Windowed || offer.Size != int64(len(payload)) ||
		offer.SHA256 != hex.EncodeToString(digest[:]) || len(result.Page) != 0 {
		t.Fatalf("did not receive a windowed, metadata-only offer for the authorized file: %q", result.Error)
	}

	ctx, stop := context.WithTimeout(t.Context(), 12*time.Second)
	defer stop()
	receiver, err := webrtc.NewPeerConnection(configuration)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := receiver.Close(); err != nil {
			t.Error(err)
		}
	})
	negotiated, ordered, channelID := true, true, uint16(0)
	channel, err := receiver.CreateDataChannel("workspace-transfer-v1", &webrtc.DataChannelInit{
		Negotiated: &negotiated, Ordered: &ordered, ID: &channelID,
	})
	if err != nil {
		t.Fatal(err)
	}
	packets := make(chan webrtc.DataChannelMessage, 16)
	channel.OnMessage(func(message webrtc.DataChannelMessage) {
		select {
		case packets <- message:
		case <-ctx.Done():
		}
	})
	if err := receiver.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: offer.SDP.SDP}); err != nil {
		t.Fatal(err)
	}
	answer, err := receiver.CreateAnswer(nil)
	if err != nil {
		t.Fatal(err)
	}
	gathered := webrtc.GatheringCompletePromise(receiver)
	if err := receiver.SetLocalDescription(answer); err != nil {
		t.Fatal(err)
	}
	select {
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	case <-gathered:
	}
	command.Action = protocol.WorkspaceTransferAnswer
	command.WorkspaceTransfer = &protocol.WorkspaceTransferCommand{
		SessionID: offer.SessionID, SDP: &protocol.MirrorSessionDescription{Type: "answer", SDP: receiver.LocalDescription().SDP},
	}
	if answered := send(command); answered.Error != "" || answered.WorkspaceTransfer != nil {
		t.Fatalf("workspace download answer rejected: %q", answered.Error)
	}

	readPacket := func() []byte {
		t.Helper()
		select {
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		case packet := <-packets:
			if packet.IsString || len(packet.Data) == 0 {
				t.Fatal("expected an ordered binary download frame")
			}
			return packet.Data
		}
		return nil
	}
	var contents bytes.Buffer
	for contents.Len() < len(payload) {
		packet := readPacket()
		limit := len(payload)
		if contents.Len() < boundary {
			limit = boundary
		}
		if packet[0] != 1 || contents.Len()+len(packet)-1 > limit {
			t.Fatal("invalid data frame for the exact source")
		}
		contents.Write(packet[1:])
		if contents.Len() == boundary {
			timer := time.NewTimer(120 * time.Millisecond)
			defer timer.Stop()
			select {
			case <-packets:
				t.Fatal("environment child sent the next window without a receipt")
			case <-timer.C:
			}
			if cancelDuringTURN {
				command.Action = protocol.WorkspaceTransferCancel
				command.WorkspaceTransfer = &protocol.WorkspaceTransferCommand{SessionID: offer.SessionID}
				if canceled := send(command); canceled.Error != "" {
					t.Fatalf("runtime failed to cancel the unacknowledged transfer: %q", canceled.Error)
				}
				if canceledAgain := send(command); canceledAgain.Error != errWorkspaceDownloadSession.Error() {
					t.Fatalf("expected the canceled session to be released, got %q", canceledAgain.Error)
				}
				if transferred := wire.forwarded.Load(); transferred <= boundary {
					t.Fatalf("expected TURN to forward the staged window, got %d UDP bytes", transferred)
				}
				select {
				case packet := <-packets:
					t.Fatalf("runtime sent %d bytes after cancellation", len(packet.Data))
				default:
				}
				t.Logf("runtime child canceled with %d staged bytes and an unacknowledged window; TURN forwarded %d UDP bytes", boundary, wire.forwarded.Load())
				return
			}
			var windowReceipt [9]byte
			windowReceipt[0] = 4
			binary.BigEndian.PutUint64(windowReceipt[1:], boundary)
			if err := channel.Send(windowReceipt[:]); err != nil {
				t.Fatal(err)
			}
		}
	}
	if !bytes.Equal(contents.Bytes(), payload) {
		t.Fatal("download changed the source bytes")
	}
	finish := readPacket()
	if len(finish) != 41 || finish[0] != 2 || binary.BigEndian.Uint64(finish[1:9]) != uint64(len(payload)) ||
		!bytes.Equal(finish[9:], digest[:]) {
		t.Fatal("unexpected final size or digest")
	}
	finish[0] = 3
	if err := channel.Send(finish); err != nil {
		t.Fatal(err)
	}
	t.Logf("runtime child paused at %d bytes and delivered %d verified bytes over Pion", boundary, len(payload))
}
