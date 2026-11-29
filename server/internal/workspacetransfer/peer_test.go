package workspacetransfer

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/pion/webrtc/v4"
)

func TestApplyAnswerHonorsDeadlineWhenRemotePeerDisappears(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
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
	if err := receiver.Close(); err != nil {
		t.Fatal(err)
	}

	handshakeCtx, stopHandshake := context.WithTimeout(ctx, 50*time.Millisecond)
	defer stopHandshake()
	if err := sender.ApplyAnswer(handshakeCtx, answer); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected handshake deadline with disappeared answerer, got %v", err)
	}
	if err := sender.Send(ctx, Source{}); !errors.Is(err, ErrClosed) {
		t.Fatalf("expected abandoned peer to reject sends, got %v", err)
	}
	t.Log("applying a real answer after teardown expired at the caller deadline and closed the sending peer")
}
