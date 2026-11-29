package workspacetransfer

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"fmt"
	"io"

	"github.com/multica-ai/multica/server/pkg/protocol"
)

const (
	frameSize         = 32 * 1024
	receiptSize       = 1 + 8 + sha256.Size
	windowBytes       = protocol.WorkspaceDownloadWindowBytes
	windowReceiptSize = 1 + 8
	// Folder archives get disjoint packet kinds so a file receiver cannot
	// accept the archive as a regular file on an incorrectly relayed offer.
	folderFrameMask byte = 1 << 7
)

const (
	dataFrame byte = iota + 1
	finishFrame
	receiptFrame
	windowReceiptFrame
)

var ErrIntegrity = errors.New("workspace transfer content differs from manifest")

// Manifest describes the exact bytes authorized by signaling.
type Manifest struct {
	Size   int64
	SHA256 [sha256.Size]byte
}

// Source streams the entire payload through EOF.
type Source struct {
	Manifest
	Reader io.Reader
}

// Destination stages the payload. Callers own cleanup on failure and must
// publish staged bytes only after verification.
type Destination struct {
	Manifest
	Writer io.Writer
}

// Send returns success only after the receiver confirms the exact size and
// SHA-256. Cancellation interrupts channel I/O. Caller-supplied blocking I/O
// must observe ctx separately. A transfer failure closes the peer.
func (s *Sender) Send(ctx context.Context, src Source) error {
	return s.send(ctx, src, false)
}

// SendWindowed pauses at each non-final 2 MiB boundary until the receiver
// confirms it has staged that window. Both peers must opt in during signaling.
func (s *Sender) SendWindowed(ctx context.Context, src Source) error {
	return s.send(ctx, src, true)
}

func (s *Sender) send(ctx context.Context, src Source, windowed bool) error {
	return s.run(ctx, src.Manifest, func() error {
		relayed := s.usesRelay()
		if relayed {
			s.dc.SetBufferedAmountLowThreshold(relaySendLowWater)
		}
		digest := sha256.New()
		remaining := src.Size
		var frame [frameSize]byte
		emptyReads := 0
		for {
			if err := ctx.Err(); err != nil {
				return err
			}
			// The extra byte detects a source larger than its manifest.
			limit := remaining
			if limit < frameSize-1 {
				limit++
			}
			if windowed && remaining > 0 {
				limit = min(limit, windowBytes-(src.Size-remaining)%windowBytes)
			}
			n, err := src.Reader.Read(frame[1 : 1+min(limit, frameSize-1)])
			if cancelErr := ctx.Err(); cancelErr != nil {
				return cancelErr
			}
			switch {
			case n < 0 || int64(n) > remaining || n > frameSize-1:
				return fmt.Errorf("%w: source exceeds declared size", ErrIntegrity)
			case err != nil && !errors.Is(err, io.EOF):
				return fmt.Errorf("read transfer source: %w", err)
			case n > 0:
				if relayed {
					if err := s.waitForRelaySendBudget(ctx, n+1); err != nil {
						return err
					}
				}
				emptyReads = 0
				remaining -= int64(n)
				digest.Write(frame[1 : n+1])
				frame[0] = s.frameMask | dataFrame
				if err := writePacket(s.channel, frame[:n+1]); err != nil {
					return err
				}
				if written := src.Size - remaining; windowed && remaining > 0 && written%windowBytes == 0 {
					if err := waitForWindowReceipt(ctx, s.channel, frame[:], s.frameMask, written); err != nil {
						return err
					}
				}
			case err == nil:
				emptyReads++
				if emptyReads == 100 {
					return io.ErrNoProgress
				}
			}
			if errors.Is(err, io.EOF) {
				break
			}
		}
		if remaining != 0 || [sha256.Size]byte(digest.Sum(nil)) != src.SHA256 {
			return fmt.Errorf("%w: source size or SHA-256", ErrIntegrity)
		}
		finish := encodeManifest(s.frameMask|finishFrame, src.Manifest)
		if err := writePacket(s.channel, finish[:]); err != nil {
			return err
		}
		got, err := readPacket(s.channel, frame[:])
		if err != nil {
			return err
		}
		want := encodeManifest(s.frameMask|receiptFrame, src.Manifest)
		if len(got) != receiptSize || [receiptSize]byte(got) != want {
			return fmt.Errorf("%w: invalid receiver receipt", ErrProtocol)
		}
		return nil
	})
}

func waitForWindowReceipt(ctx context.Context, channel packetChannel, frame []byte, mask byte, written int64) error {
	got, err := readPacket(channel, frame)
	if err != nil {
		return fmt.Errorf("read transfer window receipt: %w", err)
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if len(got) != windowReceiptSize || got[0] != mask|windowReceiptFrame ||
		binary.BigEndian.Uint64(got[1:]) != uint64(written) {
		return fmt.Errorf("%w: invalid receiver window receipt", ErrProtocol)
	}
	return nil
}

// Receive accepts only the declared bytes. It returns after the verified
// staging receipt is acknowledged by the transport. Keep the sender open
// until Receive returns so SCTP can finish acknowledging the receipt.
func (r *Receiver) Receive(ctx context.Context, dst Destination) error {
	return r.receive(ctx, dst, false)
}

// ReceiveWindowed confirms each non-final window after its bytes are staged.
func (r *Receiver) ReceiveWindowed(ctx context.Context, dst Destination) error {
	return r.receive(ctx, dst, true)
}

func (r *Receiver) receive(ctx context.Context, dst Destination, windowed bool) error {
	return r.run(ctx, dst.Manifest, func() error {
		digest := sha256.New()
		remaining := dst.Size
		var frame [frameSize]byte
		for {
			packet, err := readPacket(r.channel, frame[:])
			if err != nil {
				return err
			}
			if err := ctx.Err(); err != nil {
				return err
			}
			switch packet[0] {
			case r.frameMask | dataFrame:
				data := packet[1:]
				if len(data) == 0 || int64(len(data)) > remaining {
					return fmt.Errorf("%w: invalid payload size", ErrIntegrity)
				}
				if windowed && int64(len(data)) > windowBytes-(dst.Size-remaining)%windowBytes {
					return fmt.Errorf("%w: payload crossed receiver window", ErrProtocol)
				}
				n, err := dst.Writer.Write(data)
				if err != nil {
					return fmt.Errorf("write transfer destination: %w", err)
				}
				if err := ctx.Err(); err != nil {
					return err
				}
				if n != len(data) {
					return fmt.Errorf("write transfer destination: %w", io.ErrShortWrite)
				}
				remaining -= int64(n)
				digest.Write(data)
				if written := dst.Size - remaining; windowed && remaining > 0 && written%windowBytes == 0 {
					var receipt [windowReceiptSize]byte
					receipt[0] = r.frameMask | windowReceiptFrame
					binary.BigEndian.PutUint64(receipt[1:], uint64(written))
					if err := writePacket(r.channel, receipt[:]); err != nil {
						return fmt.Errorf("write transfer window receipt: %w", err)
					}
				}
			case r.frameMask | finishFrame:
				want := encodeManifest(r.frameMask|finishFrame, dst.Manifest)
				if len(packet) != receiptSize || [receiptSize]byte(packet) != want ||
					remaining != 0 || [sha256.Size]byte(digest.Sum(nil)) != dst.SHA256 {
					return fmt.Errorf("%w: receiver size or SHA-256", ErrIntegrity)
				}
				receipt := encodeManifest(r.frameMask|receiptFrame, dst.Manifest)
				if err := writePacket(r.channel, receipt[:]); err != nil {
					return err
				}
				// DataChannel.Write only queues the receipt. Keep it live until
				// SCTP has sent it and the remote SCTP peer has acknowledged it.
				for r.dc.BufferedAmount() > 0 {
					select {
					case <-ctx.Done():
						return ctx.Err()
					case <-r.closed:
						return ErrClosed
					case <-r.drained:
					}
				}
				return nil
			default:
				return fmt.Errorf("%w: expected payload or finish", ErrProtocol)
			}
		}
	})
}

func (p *peer) run(ctx context.Context, manifest Manifest, transfer func() error) (err error) {
	if manifest.Size < 0 {
		return fmt.Errorf("%w: negative declared size", ErrIntegrity)
	}
	if !p.transfer.TryLock() {
		return ErrBusy
	}
	defer p.transfer.Unlock()
	select {
	case <-p.closed:
		return ErrClosed
	default:
	}
	stop := context.AfterFunc(ctx, p.startClose)
	defer func() {
		stop()
		if canceled := ctx.Err(); canceled != nil {
			err = canceled
		}
		if err != nil {
			// Transfer I/O has returned. Cancellation lets the owner clean up the file before joining ICE shutdown.
			err = errors.Join(err, p.closeWithin(ctx))
		}
	}()

	if err := p.waitOpen(ctx); err != nil {
		return err
	}
	return transfer()
}

func encodeManifest(kind byte, manifest Manifest) [receiptSize]byte {
	var frame [receiptSize]byte
	frame[0] = kind
	binary.BigEndian.PutUint64(frame[1:9], uint64(manifest.Size))
	copy(frame[9:], manifest.SHA256[:])
	return frame
}

func readPacket(channel packetChannel, buffer []byte) ([]byte, error) {
	n, text, err := channel.ReadDataChannel(buffer)
	if err != nil {
		return nil, fmt.Errorf("read transfer data channel: %w", err)
	}
	if n == 0 || text {
		return nil, fmt.Errorf("%w: expected a binary packet with a frame type", ErrProtocol)
	}
	return buffer[:n], nil
}

func writePacket(channel packetChannel, frame []byte) error {
	n, err := channel.Write(frame)
	if err != nil {
		return fmt.Errorf("write transfer data channel: %w", err)
	}
	if n != len(frame) {
		return fmt.Errorf("write transfer data channel: %w", io.ErrShortWrite)
	}
	return nil
}
