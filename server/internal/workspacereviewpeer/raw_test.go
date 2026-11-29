package workspacereviewpeer

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/pion/webrtc/v4"
)

func TestCanceledReadReleasesTheSamePeer(t *testing.T) {
	ctx, stop := context.WithTimeout(t.Context(), 5*time.Second)
	defer stop()
	started := make(chan struct{})
	canceled := make(chan struct{})
	raw, _ := rawClient(t, ctx, func(read context.Context, request Request) (json.RawMessage, error) {
		if request.Path == "closed" {
			close(started)
			<-read.Done()
			close(canceled)
			return nil, read.Err()
		}
		return json.RawMessage(`{"path":"open"}`), nil
	})
	raw.send(t, `{"id":1,"op":"directories.list","path":"closed"}`)
	await(t, ctx, started)
	raw.send(t, `{"id":1,"op":"cancel"}`)
	await(t, ctx, canceled)
	var reply responseFrame
	if err := decodeFrame(await(t, ctx, raw.message), MaxResponseBytes, &reply); err != nil || reply.ID != 1 || reply.Error != failed {
		t.Fatalf("canceled read reply: %+v, %v", reply, err)
	}
	raw.send(t, `{"id":1,"op":"cancel"}`)
	raw.send(t, `{"id":2,"op":"directories.list","path":"open"}`)
	reply = responseFrame{}
	if err := decodeFrame(await(t, ctx, raw.message), MaxResponseBytes, &reply); err != nil || reply.ID != 2 || string(reply.Result) != `{"path":"open"}` {
		t.Fatalf("next read on the same peer: %+v, %v", reply, err)
	}
}

type rawPeer struct {
	conn    *webrtc.PeerConnection
	channel *webrtc.DataChannel
	ready   chan struct{}
	message chan webrtc.DataChannelMessage
}

func TestParallelReadCompletesWhileOtherLaneIsPending(t *testing.T) {
	directory := Request{Operation: ListDirectories, Path: "src"}
	history := Request{Operation: GitHistory}
	for _, scenario := range []struct {
		stalled, ready Request
	}{
		{stalled: history, ready: directory},
		{stalled: directory, ready: history},
	} {
		t.Run(string(scenario.stalled.Operation), func(t *testing.T) {
			ctx, stop := context.WithTimeout(t.Context(), 5*time.Second)
			defer stop()
			started := make(chan struct{})
			raw, _ := rawClientWithParallelReads(t, ctx, true, func(read context.Context, request Request) (json.RawMessage, error) {
				if request.Operation == scenario.stalled.Operation {
					close(started)
					<-read.Done()
					return nil, read.Err()
				}
				return json.Marshal(request)
			})
			send := func(id uint32, request Request) {
				t.Helper()
				packet, err := json.Marshal(requestFrame{ID: id, Request: request})
				if err != nil {
					t.Fatal(err)
				}
				raw.send(t, string(packet))
			}
			send(1, scenario.stalled)
			await(t, ctx, started)
			send(2, scenario.ready)
			var reply responseFrame
			var resolved Request
			if err := decodeFrame(await(t, ctx, raw.message), MaxResponseBytes, &reply); err != nil {
				t.Fatal(err)
			}
			if err := json.Unmarshal(reply.Result, &resolved); err != nil || reply.ID != 2 || resolved != scenario.ready {
				t.Fatalf("reply from the available lane: %+v, %v", reply, err)
			}
			raw.send(t, `{"id":1,"op":"cancel"}`)
			reply = responseFrame{}
			if err := decodeFrame(await(t, ctx, raw.message), MaxResponseBytes, &reply); err != nil || reply.ID != 1 || reply.Error != failed {
				t.Fatalf("cancellation acknowledgement: %+v, %v", reply, err)
			}
		})
	}
}

func newRawPeer(t *testing.T) rawPeer {
	t.Helper()
	conn, err := webrtc.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	cleanup(t, conn.Close)
	negotiated, ordered, id := true, true, uint16(2)
	channel, err := conn.CreateDataChannel("workspace-review-v1", &webrtc.DataChannelInit{Negotiated: &negotiated, Ordered: &ordered, ID: &id})
	if err != nil {
		t.Fatal(err)
	}
	p := rawPeer{conn: conn, channel: channel, ready: make(chan struct{}), message: make(chan webrtc.DataChannelMessage, 4)}
	channel.OnOpen(func() { close(p.ready) })
	channel.OnMessage(func(message webrtc.DataChannelMessage) { p.message <- message })
	return p
}

func (p rawPeer) send(t *testing.T, packet string) {
	t.Helper()
	if err := p.channel.SendText(packet); err != nil {
		t.Fatal(err)
	}
}

func (p rawPeer) gather(t *testing.T, ctx context.Context, description webrtc.SessionDescription) webrtc.SessionDescription {
	t.Helper()
	pending := webrtc.GatheringCompletePromise(p.conn)
	if err := p.conn.SetLocalDescription(description); err != nil {
		t.Fatal(err)
	}
	await(t, ctx, pending)
	return *p.conn.LocalDescription()
}

func rawClient(t *testing.T, ctx context.Context, handler Handler) (rawPeer, *Server) {
	t.Helper()
	return rawClientWithParallelReads(t, ctx, false, handler)
}

func rawClientWithParallelReads(t *testing.T, ctx context.Context, parallelReads bool, handler Handler) (rawPeer, *Server) {
	t.Helper()
	raw := newRawPeer(t)
	offer, err := raw.conn.CreateOffer(nil)
	if err != nil {
		t.Fatal(err)
	}
	server, answer, err := NewAnswer(ctx, webrtc.Configuration{}, raw.gather(t, ctx, offer), parallelReads, handler)
	if err != nil {
		t.Fatal(err)
	}
	cleanup(t, server.Close)
	if err := raw.conn.SetRemoteDescription(answer); err != nil {
		t.Fatal(err)
	}
	await(t, ctx, raw.ready)
	return raw, server
}

func rawServer(t *testing.T, ctx context.Context) (*Client, rawPeer) {
	t.Helper()
	client, offer, err := NewOffer(ctx, webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	cleanup(t, client.Close)
	raw := newRawPeer(t)
	if err := raw.conn.SetRemoteDescription(offer); err != nil {
		t.Fatal(err)
	}
	answer, err := raw.conn.CreateAnswer(nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := client.ApplyAnswer(ctx, raw.gather(t, ctx, answer)); err != nil {
		t.Fatal(err)
	}
	await(t, ctx, raw.ready)
	return client, raw
}
