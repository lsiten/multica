package sandboxtest

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	opensandbox "github.com/alibaba/OpenSandbox/sdks/sandbox/go"
)

var (
	ErrInvalidEndpoint = errors.New("invalid OpenSandbox endpoint")
	ErrInvalidImage    = errors.New("a pinned E2E image is required")
)

const (
	runTimeout     = 5 * time.Minute
	readyTimeout   = 45 * time.Second
	cleanupTimeout = 15 * time.Second
)

type Config struct {
	Endpoint       string
	APIKey         string
	Image          string
	UseServerProxy bool
}

type Client struct {
	config opensandbox.ConnectionConfig
	image  string
}

// CheckConnection verifies authenticated lifecycle access without creating a sandbox.
func (c *Client) CheckConnection(ctx context.Context) error {
	manager := opensandbox.NewSandboxManager(c.config)
	_, err := manager.ListSandboxInfos(ctx, opensandbox.ListOptions{PageSize: 1})
	if err := errors.Join(err, manager.Close()); err != nil {
		return fmt.Errorf("check OpenSandbox lifecycle connection: %w", err)
	}
	return nil
}

func NewClient(config Config) (*Client, error) {
	endpoint, err := url.Parse(config.Endpoint)
	if err != nil || endpoint.Hostname() == "" || endpoint.User != nil ||
		(endpoint.Scheme != "http" && endpoint.Scheme != "https") ||
		(endpoint.Path != "" && endpoint.Path != "/") || endpoint.RawQuery != "" || endpoint.Fragment != "" {
		return nil, ErrInvalidEndpoint
	}
	if endpoint.Scheme == "http" && endpoint.Hostname() != "localhost" && !net.ParseIP(endpoint.Hostname()).IsLoopback() {
		return nil, ErrInvalidEndpoint
	}
	image := strings.TrimSpace(config.Image)
	lastPart := image[strings.LastIndex(image, "/")+1:]
	tag, version, tagged := strings.Cut(lastPart, ":")
	if !tagged || tag == "" || version == "" || version == "latest" || strings.ContainsAny(image, "\t\n\r ") {
		return nil, ErrInvalidImage
	}
	return &Client{
		config: opensandbox.ConnectionConfig{
			Domain:         endpoint.Host,
			Protocol:       endpoint.Scheme,
			UseServerProxy: config.UseServerProxy,
			RequestTimeout: readyTimeout,
			Headers:        map[string]string{"OPEN-SANDBOX-API-KEY": config.APIKey},
			HTTPClient: &http.Client{
				CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse },
			},
		},
		image: image,
	}, nil
}

func (c *Client) create(ctx context.Context, rules []opensandbox.NetworkRule) (*opensandbox.Sandbox, error) {
	ttl := int((runTimeout + readyTimeout + cleanupTimeout).Seconds())
	sandbox, err := opensandbox.CreateSandbox(ctx, c.config, opensandbox.SandboxCreateOptions{
		Image:          c.image,
		TimeoutSeconds: &ttl,
		ReadyTimeout:   readyTimeout,
		SecureAccess:   !c.config.UseServerProxy,
		ResourceLimits: opensandbox.ResourceLimits{"cpu": "1", "memory": "1Gi"},
		Metadata:       map[string]string{"managed-by": "multica", "purpose": "e2e"},
		NetworkPolicy:  &opensandbox.NetworkPolicy{DefaultAction: "deny", Egress: rules},
	})
	if err != nil {
		return nil, fmt.Errorf("allocate E2E sandbox: %w", err)
	}
	return sandbox, nil
}

func cleanupSandbox(ctx context.Context, sandbox *opensandbox.Sandbox) error {
	cleanupCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), cleanupTimeout)
	defer cancel()
	if err := errors.Join(reclaimSandbox(cleanupCtx, sandbox.Kill), sandbox.Close()); err != nil {
		return fmt.Errorf("reclaim E2E sandbox %s: %w", sandbox.ID(), err)
	}
	return nil
}

func reclaimSandbox(ctx context.Context, kill func(context.Context) error) error {
	var err error
	for attempt := 0; attempt < 3; attempt++ {
		if attempt > 0 {
			timer := time.NewTimer(time.Duration(attempt) * time.Second)
			select {
			case <-ctx.Done():
				timer.Stop()
				return errors.Join(err, ctx.Err())
			case <-timer.C:
			}
		}
		err = kill(ctx)
		if err == nil {
			return nil
		}
		var response *opensandbox.APIError
		if errors.As(err, &response) && response.StatusCode < 500 {
			if response.StatusCode == http.StatusNotFound {
				return nil
			}
			return err
		}
	}
	return err
}
