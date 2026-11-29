package workspacetransfer

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"io"
	"math/rand/v2"
	"testing"
	"time"

	"github.com/pion/webrtc/v4"
)

func TestDirectTransferReusesPeerAndVerifiesReceipt(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	sender, receiver := connectPeers(t, ctx)

	assertDirect := func(t *testing.T, peer *webrtc.PeerConnection) {
		t.Helper()
		transport := peer.SCTP().Transport()
		pair, err := transport.ICETransport().GetSelectedCandidatePair()
		if err != nil || pair == nil || pair.Local == nil || pair.Remote == nil {
			t.Fatalf("expected a selected ICE path, got %v, %v", pair, err)
		}
		if pair.Local.Typ == webrtc.ICECandidateTypeRelay || pair.Remote.Typ == webrtc.ICECandidateTypeRelay {
			t.Fatalf("expected direct ICE, got candidate types %s and %s", pair.Local.Typ, pair.Remote.Typ)
		}
		if len(peer.GetConfiguration().ICEServers) != 0 || transport.State() != webrtc.DTLSTransportStateConnected || len(transport.GetRemoteCertificate()) == 0 {
			t.Fatal("expected connected DTLS and no configured STUN or TURN server")
		}
	}

	for _, tc := range []struct {
		name string
		size int
	}{
		{name: "first", size: 512*1024 + 17},
		{name: "empty", size: 0},
		{name: "warm", size: 256*1024 + 7},
	} {
		t.Run(tc.name, func(t *testing.T) {
			payload := fixture(tc.size)
			manifest := Manifest{Size: int64(tc.size), SHA256: sha256.Sum256(payload)}
			var dst bytes.Buffer
			received := make(chan error, 1)
			go func() { received <- receiver.Receive(ctx, Destination{Manifest: manifest, Writer: &dst}) }()
			err := sender.Send(ctx, Source{Manifest: manifest, Reader: bytes.NewReader(payload)})
			receiveErr := <-received
			if err != nil || receiveErr != nil {
				t.Fatalf("send error = %v, receive error = %v", err, receiveErr)
			}
			if !bytes.Equal(payload, dst.Bytes()) {
				t.Fatalf("receiver payload mismatch: got %d bytes", dst.Len())
			}
			assertDirect(t, sender.pc)
			assertDirect(t, receiver.pc)
			t.Logf("receipt confirmed %d bytes SHA256 %x over encrypted direct ICE with zero configured ICE servers", dst.Len(), sha256.Sum256(dst.Bytes()))
		})
	}
}

func TestReceiverRejectsUnverifiedTransfer(t *testing.T) {
	for _, mode := range []string{"hash mismatch", "size mismatch", "short write", "canceled write"} {
		t.Run(mode, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
			defer cancel()
			sender, receiver := connectPeers(t, ctx)
			receiverCtx, cancelReceiver := context.WithCancel(ctx)
			defer cancelReceiver()
			payload := fixture(70_000)
			manifest := Manifest{Size: int64(len(payload)), SHA256: sha256.Sum256(payload)}
			sinkManifest := manifest
			var dst bytes.Buffer
			var writer io.Writer = &dst
			wantErr := ErrIntegrity
			switch mode {
			case "hash mismatch":
				sinkManifest.SHA256 = sha256.Sum256([]byte("different authorized content"))
			case "size mismatch":
				sinkManifest.Size = 1
			case "short write":
				writer = interruptedWriter{buffer: &dst}
				wantErr = io.ErrShortWrite
			case "canceled write":
				writer = interruptedWriter{buffer: &dst, cancel: cancelReceiver}
				wantErr = context.Canceled
			}
			received := make(chan error, 1)
			go func() { received <- receiver.Receive(receiverCtx, Destination{Manifest: sinkManifest, Writer: writer}) }()
			sendErr := sender.Send(ctx, Source{Manifest: manifest, Reader: bytes.NewReader(payload)})
			receiveErr := <-received
			if sendErr == nil || !errors.Is(receiveErr, wantErr) {
				t.Fatalf("transfer reported success or wrong failure: send %v, receive %v, want %v", sendErr, receiveErr, wantErr)
			}
			switch mode {
			case "hash mismatch":
				if !bytes.Equal(dst.Bytes(), payload) {
					t.Fatal("hash failure did not exercise a complete staged payload")
				}
			case "size mismatch":
				if dst.Len() != 0 {
					t.Fatalf("receiver wrote %d bytes beyond its 1-byte authorization", dst.Len())
				}
			case "short write", "canceled write":
				if !bytes.Equal(dst.Bytes(), payload[:19]) {
					t.Fatalf("partial staged data = %d bytes, want first 19 fixture bytes", dst.Len())
				}
			}
			t.Logf("no success receipt after %s; staged bytes=%d; sender error=%v; receiver error=%v", mode, dst.Len(), sendErr, receiveErr)
		})
	}
}

func TestReceiverRejectsCorruptedBytesWithMatchingFinishManifest(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	sender, receiver := connectPeers(t, ctx)
	want := []byte("payload")
	manifest := Manifest{Size: int64(len(want)), SHA256: sha256.Sum256(want)}
	corrupt := []byte("payloae")
	var dst bytes.Buffer
	received := make(chan error, 1)
	go func() { received <- receiver.Receive(ctx, Destination{Manifest: manifest, Writer: &dst}) }()

	if _, err := sender.channel.Write(append([]byte{dataFrame}, corrupt...)); err != nil {
		t.Fatal(err)
	}
	finish := encodeManifest(finishFrame, manifest)
	if _, err := sender.channel.Write(finish[:]); err != nil {
		t.Fatal(err)
	}
	if err := <-received; !errors.Is(err, ErrIntegrity) || !bytes.Equal(dst.Bytes(), corrupt) {
		t.Fatalf("expected digest rejection after writing corrupt bytes, got %q with error %v", dst.Bytes(), err)
	}
	t.Logf("receiver rejected %d staged bytes with wrong SHA-256 despite matching final frame", dst.Len())
}

func TestReceiverCanCloseAfterAcknowledging(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	sender, receiver := connectPeers(t, ctx)
	payload := fixture(70_000)
	manifest := Manifest{Size: int64(len(payload)), SHA256: sha256.Sum256(payload)}
	received := make(chan error, 1)
	go func() {
		receiveErr := receiver.Receive(ctx, Destination{Manifest: manifest, Writer: io.Discard})
		received <- errors.Join(receiveErr, receiver.Close())
	}()
	sendErr := sender.Send(ctx, Source{Manifest: manifest, Reader: bytes.NewReader(payload)})
	if receiveErr := <-received; sendErr != nil || receiveErr != nil {
		t.Fatalf("expected receipt to survive receiver cleanup, got send %v and receive %v", sendErr, receiveErr)
	}
	t.Log("both peers completed despite immediate receiver cleanup")
}

type interruptedWriter struct {
	buffer *bytes.Buffer
	cancel context.CancelFunc
}

func (w interruptedWriter) Write(p []byte) (int, error) {
	n, err := w.buffer.Write(p[:19])
	if w.cancel != nil {
		w.cancel()
	}
	return n, err
}

func connectPeers(t *testing.T, ctx context.Context) (*Sender, *Receiver) {
	t.Helper()
	config := webrtc.Configuration{}
	sender, offer, err := NewOffer(ctx, config)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := sender.Close(); err != nil {
			t.Error(err)
		}
	})
	receiver, answer, err := NewAnswer(ctx, config, offer)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := receiver.Close(); err != nil {
			t.Error(err)
		}
	})
	if err := sender.ApplyAnswer(ctx, answer); err != nil {
		t.Fatal(err)
	}
	return sender, receiver
}

func fixture(size int) []byte {
	payload := make([]byte, size)
	generator := rand.NewPCG(35, 80)
	for i := range payload {
		payload[i] = byte(generator.Uint64())
	}
	return payload
}
