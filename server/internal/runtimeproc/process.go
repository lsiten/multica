package runtimeproc

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"sync"
	"time"
)

// Process owns only the child it started. Root cancellation terminates and reaps
// that child; independent domain descendants remain the domain handler's duty.
// No automatic restart or PID-based adoption is attempted.
type Process struct {
	Client      *Client
	cmd         *exec.Cmd
	done        chan struct{}
	watcherDone chan struct{}
	mu          sync.Mutex
	waitErr     error
}

// Wait observes actual child exit, not a health timeout. It also joins supervision.
func (p *Process) Wait(ctx context.Context) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-p.done:
	}
	<-p.watcherDone
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.waitErr
}

// Stop requests domain cleanup and durable stopped receipt, then waits for exit.
// Failure leaves ownership suspect. Close is the bounded forced cleanup for callers.
func (p *Process) Stop(ctx context.Context) error {
	status, err := p.Client.Health(ctx)
	if err != nil {
		return err
	}
	req, err := p.Client.Request("stop", status.Fence, nil)
	if err != nil {
		return err
	}
	if deadline, ok := ctx.Deadline(); ok && deadline.Before(req.Deadline) {
		req.Deadline = deadline
	}
	out, err := p.Client.Call(ctx, req)
	if err != nil {
		return err
	}
	if out.Receipt == nil || out.Receipt.State != "completed" || out.Receipt.Error != nil || out.Status.State != "stopped" {
		return errors.New("runtime stop remains unconfirmed")
	}
	return p.Wait(ctx)
}

// Close forcibly terminates the exact owned process and joins its goroutines.
// It never claims that domain descendants stopped or removes ownership evidence.
func (p *Process) Close() error {
	select {
	case <-p.done:
	default:
		if err := p.cmd.Process.Kill(); err != nil && !errors.Is(err, os.ErrProcessDone) {
			return err
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	err := p.Wait(ctx)
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		return nil
	}
	return err
}

// PID returns the child's operating-system process id. It is stable for the
// child's whole lifetime and lets a supervisor observe an orphaned (parent-exited)
// child without keeping the Process handle alive. After the child is reaped the
// number may be reused.
func (p *Process) PID() int {
	return p.cmd.Process.Pid
}

// ReadBootstrap reads one bounded credential envelope and rejects trailing data.
func ReadBootstrap(input io.Reader, build string) (Bootstrap, error) {
	raw, err := io.ReadAll(io.LimitReader(input, maxBody+1))
	if err != nil {
		return Bootstrap{}, err
	}
	if len(raw) > maxBody {
		return Bootstrap{}, errors.New("bootstrap exceeds limit")
	}
	return decodeBootstrap(raw, build)
}

func decodeBootstrap(raw []byte, build string) (Bootstrap, error) {
	var b Bootstrap
	if json.Unmarshal(bytes.TrimSpace(raw), &b) != nil {
		return b, errors.New("invalid runtime bootstrap")
	}
	if err := b.validate(); err != nil {
		return b, err
	}
	if b.Identity.Build != build {
		return b, errors.New("runtime bootstrap build mismatch")
	}
	return b, nil
}

// RunProbe runs only transport lifecycle, with no domain capabilities. Application
// entrypoints must select a real domain Config explicitly for any other service.
func RunProbe(ctx context.Context, input io.Reader, build string) error {
	b, err := ReadBootstrap(input, build)
	if err != nil {
		return err
	}
	return runProbe(ctx, b)
}

func runProbe(ctx context.Context, b Bootstrap) error {
	if b.Identity.Scope.Service != "probe" {
		return errors.New("runtime domain service is not implemented")
	}
	s, err := NewService(Config{Bootstrap: b})
	if err != nil {
		return err
	}
	return s.Serve(ctx)
}
