package workspacetransfer

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

func TestWindowedTransferWaitsForDestinationWrite(t *testing.T) {
	writeErr := errors.New("staging write failed")
	for _, tc := range []struct {
		name string
		err  error
	}{
		{name: "write resumes"},
		{name: "receiver cancels", err: context.Canceled},
		{name: "write fails", err: writeErr},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx, stop := context.WithTimeout(t.Context(), 10*time.Second)
			defer stop()
			receiveCtx, cancelReceive := context.WithCancel(ctx)
			defer cancelReceive()
			sender, receiver := connectPeers(t, ctx)
			file, err := os.Create(filepath.Join(t.TempDir(), "staged"))
			if err != nil {
				t.Fatal(err)
			}
			defer file.Close()
			writer := &windowStagingFile{file: file, blocked: make(chan int64, 1), release: make(chan error, 1), ctx: ctx}
			payload := fixture(windowBytes + 123)
			manifest := Manifest{Size: int64(len(payload)), SHA256: sha256.Sum256(payload)}
			reader := &countedTransferSource{Reader: bytes.NewReader(payload)}
			received, sent := make(chan error, 1), make(chan error, 1)
			go func() {
				received <- receiver.ReceiveWindowed(receiveCtx, Destination{Manifest: manifest, Writer: writer})
			}()
			go func() { sent <- sender.SendWindowed(ctx, Source{Manifest: manifest, Reader: reader}) }()

			select {
			case offset := <-writer.blocked:
				if info, err := file.Stat(); err != nil || info.Size() != offset || offset >= windowBytes {
					t.Fatalf("expected the last write in the first window to still be pending: file=%v, offset=%d, err=%v", info, offset, err)
				}
			case <-ctx.Done():
				t.Fatal("receiver did not reach the staging gate")
			}
			select {
			case err := <-sent:
				t.Fatalf("sender finished before the staged write: %v", err)
			case <-time.After(150 * time.Millisecond):
			}
			if got := reader.read.Load(); got != windowBytes {
				t.Fatalf("sender read %d bytes while the write was pending, want %d", got, windowBytes)
			}
			if tc.err == context.Canceled {
				cancelReceive()
			}
			// Complete the outstanding write even when cancellation raced with it.
			var diskErr error
			if tc.err == writeErr {
				diskErr = writeErr
			}
			writer.release <- diskErr
			receiveErr, sendErr := <-received, <-sent
			if tc.err != nil {
				if !errors.Is(receiveErr, tc.err) || sendErr == nil || reader.read.Load() != windowBytes {
					t.Fatalf("interrupted write advanced past the first window: receiver=%v, sender=%v, read=%d", receiveErr, sendErr, reader.read.Load())
				}
				return
			}
			if receiveErr != nil || sendErr != nil {
				t.Fatalf("staged transfer failed after write resumed: receiver=%v, sender=%v", receiveErr, sendErr)
			}
			staged, err := os.ReadFile(file.Name())
			if err != nil || !bytes.Equal(staged, payload) {
				t.Fatalf("staged file has %d bytes or differs from source: %v", len(staged), err)
			}
		})
	}
}

type countedTransferSource struct {
	*bytes.Reader
	read atomic.Int64
}

func (r *countedTransferSource) Read(data []byte) (int, error) {
	n, err := r.Reader.Read(data)
	r.read.Add(int64(n))
	return n, err
}

type windowStagingFile struct {
	file    *os.File
	blocked chan int64
	release chan error
	ctx     context.Context
	written int64
}

func (w *windowStagingFile) Write(data []byte) (int, error) {
	if w.written+int64(len(data)) == windowBytes {
		w.blocked <- w.written
		select {
		case err := <-w.release:
			if err != nil {
				return 0, err
			}
		case <-w.ctx.Done():
			return 0, w.ctx.Err()
		}
	}
	n, err := w.file.Write(data)
	w.written += int64(n)
	return n, err
}

func TestBackpressureBoundsSourceReadAheadDuringStalledWrite(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	sender, receiver := connectPeers(t, ctx)
	payload := fixture(4 << 20)
	manifest := Manifest{Size: int64(len(payload)), SHA256: sha256.Sum256(payload)}
	reader := bytes.NewReader(payload)
	writer := &stalledDestination{entered: make(chan struct{}), release: make(chan struct{})}
	senderCtx, stopSender := context.WithCancel(ctx)
	defer stopSender()
	received := make(chan error, 1)
	sent := make(chan error, 1)
	go func() { received <- receiver.Receive(ctx, Destination{Manifest: manifest, Writer: writer}) }()
	go func() { sent <- sender.Send(senderCtx, Source{Manifest: manifest, Reader: reader}) }()
	select {
	case <-writer.entered:
	case <-ctx.Done():
		close(writer.release)
		t.Fatal("receiver never reached its first write")
	}

	timer := time.AfterFunc(500*time.Millisecond, stopSender)
	defer timer.Stop()
	sendErr := <-sent
	close(writer.release)
	receiveErr := <-received
	readAhead := len(payload) - reader.Len()
	if !errors.Is(sendErr, context.Canceled) || receiveErr == nil {
		t.Fatalf("expected cancellation during backpressure, sender error %v, receiver error %v", sendErr, receiveErr)
	}
	if readAhead > 1<<20 {
		t.Fatalf("sender read %d bytes while first receiver write stalled, want at most 1 MiB", readAhead)
	}
	t.Logf("source read %d of %d bytes while the receiver's first write was stalled; both peers rejected the transfer", readAhead, len(payload))
}

type stalledDestination struct {
	entered chan struct{}
	release chan struct{}
	pending bool
}

func (w *stalledDestination) Write(data []byte) (int, error) {
	if !w.pending {
		w.pending = true
		close(w.entered)
		<-w.release
	}
	return len(data), nil
}
