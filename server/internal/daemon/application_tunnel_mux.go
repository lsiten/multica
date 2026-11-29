package daemon

import (
	"context"
	"encoding/json"
	"net"
	"sync"
	"time"

	"github.com/gorilla/websocket"
	"github.com/multica-ai/multica/server/internal/applicationgateway"
)

func (d *Daemon) readMultiplexApplicationTunnel(ctx context.Context, runtimeID string, connection *websocket.Conn) error {
	session, err := applicationgateway.NewMultiplexRuntime(connection)
	if err != nil {
		return err
	}
	var workers sync.WaitGroup
	defer workers.Wait()
	defer session.Close()
	workersLimit := make(chan struct{}, 128)
	for {
		stream, err := applicationgateway.AcceptMultiplexStream(ctx, session)
		if err != nil {
			return err
		}
		select {
		case workersLimit <- struct{}{}:
			workers.Go(func() {
				defer func() { <-workersLimit }()
				defer stream.Close()
				if err := d.forwardMultiplexApplicationStream(ctx, runtimeID, stream); err != nil && ctx.Err() == nil {
					d.logger.Debug("application multiplexed stream ended", "runtime_id", runtimeID, "error", err)
				}
			})
		default:
			if err := stream.SetWriteDeadline(time.Now().Add(time.Second)); err == nil {
				if err := applicationgateway.WriteMultiplexResult(stream, applicationgateway.MuxBusy, 0); err != nil {
					d.logger.Debug("application multiplexed stream busy response failed", "error", err)
				}
			}
			stream.Close()
		}
	}
}

func (d *Daemon) forwardMultiplexApplicationStream(ctx context.Context, runtimeID string, stream net.Conn) error {
	if err := stream.SetDeadline(time.Now().Add(5 * time.Second)); err != nil {
		return err
	}
	request, err := applicationgateway.ReadMultiplexRequest(stream)
	if err != nil {
		return err
	}
	if request.RuntimeID != runtimeID {
		return applicationgateway.WriteMultiplexResult(stream, applicationgateway.MuxRejected, 0)
	}
	command, err := d.applicationTunnelCommand(request)
	if err != nil {
		return applicationgateway.WriteMultiplexResult(stream, applicationgateway.MuxRejected, 0)
	}
	if request.Kind == "logs" {
		page, err := d.readApplicationLogs(ctx, command, request.Cursor, request.Limit)
		if err != nil {
			return applicationgateway.WriteMultiplexResult(stream, applicationgateway.MuxRejected, 0)
		}
		if err := applicationgateway.WriteMultiplexResult(stream, applicationgateway.MuxReady, 0); err != nil {
			return err
		}
		return json.NewEncoder(stream).Encode(page)
	}
	dialStarted := time.Now()
	local, err := dialApplicationOrigin(ctx, request.Port)
	dialDuration := time.Since(dialStarted)
	if err != nil {
		return applicationgateway.WriteMultiplexResult(stream, applicationgateway.MuxOriginUnavailable, dialDuration)
	}
	defer local.Close()
	if err := applicationgateway.WriteMultiplexResult(stream, applicationgateway.MuxReady, dialDuration); err != nil {
		return err
	}
	if err := stream.SetDeadline(time.Time{}); err != nil {
		return err
	}
	return applicationgateway.Bridge(stream, local)
}
