package workspacetransfer

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"os"
	"testing"
	"time"
)

func TestWindowedTransferWaitsForExactCumulativeReceipt(t *testing.T) {
	const confirmedWindow = 2 << 20
	for _, testcase := range []struct {
		name       string
		size       int
		badReceipt bool
		cancel     bool
	}{
		{name: "partial final window", size: 2*confirmedWindow + 123},
		{name: "exact final window", size: 2 * confirmedWindow},
		{name: "offset mismatch", size: confirmedWindow + 123, badReceipt: true},
		{name: "canceled while waiting", size: confirmedWindow + 123, cancel: true},
	} {
		t.Run(testcase.name, func(t *testing.T) {
			ctx, stop := context.WithTimeout(t.Context(), 10*time.Second)
			defer stop()
			sender, receiver := connectPeers(t, ctx)
			if err := receiver.waitOpen(ctx); err != nil {
				t.Fatal(err)
			}
			channel, ok := receiver.channel.(interface{ SetReadDeadline(time.Time) error })
			if !ok {
				t.Fatal("expected a deadline-capable Pion data channel")
			}
			setReadDeadline := func(deadline time.Time) {
				t.Helper()
				if err := channel.SetReadDeadline(deadline); err != nil {
					t.Fatal(err)
				}
			}
			deadline, _ := ctx.Deadline()
			setReadDeadline(deadline)
			payload := fixture(testcase.size)
			manifest := Manifest{Size: int64(testcase.size), SHA256: sha256.Sum256(payload)}
			sendCtx, cancel := context.WithCancel(ctx)
			defer cancel()
			sent := make(chan error, 1)
			go func() {
				sent <- sender.SendWindowed(sendCtx, Source{Manifest: manifest, Reader: bytes.NewReader(payload)})
			}()

			var received bytes.Buffer
			var frame [frameSize]byte
			for received.Len() < testcase.size {
				packet, err := readPacket(receiver.channel, frame[:])
				if err != nil {
					t.Fatal(err)
				}
				if packet[0] != 1 {
					t.Fatalf("unexpected frame type %d before end of payload", packet[0])
				}
				next := min((received.Len()/confirmedWindow+1)*confirmedWindow, testcase.size)
				if received.Len()+len(packet)-1 > next {
					t.Fatalf("data frame crosses the advertised byte boundary %d", next)
				}
				received.Write(packet[1:])
				if received.Len() != next || next == testcase.size {
					continue
				}
				// The reader has consumed the window. A second unacknowledged window
				// would now be observable even with SCTP backpressure enabled.
				setReadDeadline(time.Now().Add(120 * time.Millisecond))
				if packet, err := readPacket(receiver.channel, frame[:]); !errors.Is(err, os.ErrDeadlineExceeded) {
					t.Fatalf("sender did not wait at %d bytes for a durable receipt: next frame %d bytes, error %v", next, len(packet), err)
				}
				setReadDeadline(deadline)
				if testcase.cancel {
					cancel()
					if err := <-sent; !errors.Is(err, context.Canceled) {
						t.Fatalf("waiting sender did not cancel: %v", err)
					}
					t.Logf("canceled while blocked at %d bytes", next)
					return
				}
				var receipt [9]byte
				receipt[0] = 4
				offset := next
				if testcase.badReceipt {
					offset--
				}
				binary.BigEndian.PutUint64(receipt[1:], uint64(offset))
				if err := writePacket(receiver.channel, receipt[:]); err != nil {
					t.Fatal(err)
				}
				if testcase.badReceipt {
					if err := <-sent; !errors.Is(err, ErrProtocol) {
						t.Fatalf("sender accepted receipt offset %d for boundary %d: %v", offset, next, err)
					}
					t.Logf("rejected offset %d for expected boundary %d", offset, next)
					return
				}
				t.Logf("Pion sender awaited a receipt at exactly %d bytes", next)
			}
			if !bytes.Equal(received.Bytes(), payload) {
				t.Fatal("windowed payload differs from the authorized file")
			}
			finish, err := readPacket(receiver.channel, frame[:])
			if err != nil || len(finish) != 41 || finish[0] != 2 ||
				binary.BigEndian.Uint64(finish[1:9]) != uint64(testcase.size) ||
				!bytes.Equal(finish[9:], manifest.SHA256[:]) {
				t.Fatalf("invalid final manifest frame of size %d: %v", len(finish), err)
			}
			finish[0] = 3
			if err := writePacket(receiver.channel, finish); err != nil {
				t.Fatal(err)
			}
			if err := <-sent; err != nil {
				t.Fatalf("sender did not accept the final verified receipt: %v", err)
			}
			t.Logf("confirmed final %d file bytes without a redundant window receipt", received.Len())
		})
	}
}
