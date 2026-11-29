package agentdesktop

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/multica-ai/multica/server/pkg/protocol"
)

type deviceToolMux struct {
	endpoint string
	client   *http.Client
	tools    []json.RawMessage
	names    map[string]bool
	listIDs  sync.Map
}

func deviceToolEndpoint(raw string) (*url.URL, error) {
	endpoint, err := url.Parse(raw)
	if err != nil || endpoint.Scheme != "http" || endpoint.User != nil || endpoint.Port() == "" ||
		endpoint.RawQuery != "" || endpoint.Fragment != "" || len(endpoint.Path) <= 1 {
		return nil, errors.New("invalid task device tool endpoint")
	}
	address, err := netip.ParseAddr(endpoint.Hostname())
	if err != nil || !address.IsLoopback() {
		return nil, errors.New("task device tools require a loopback endpoint")
	}
	return endpoint, nil
}

func newDeviceToolMux(ctx context.Context, endpoint string) (*deviceToolMux, error) {
	if endpoint == "" {
		return nil, nil
	}
	target, err := deviceToolEndpoint(endpoint)
	if err != nil {
		return nil, err
	}
	mux := &deviceToolMux{endpoint: target.String(), client: &http.Client{
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}, names: make(map[string]bool)}
	catalogCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	raw, err := mux.call(catalogCtx, []byte(`{"jsonrpc":"2.0","method":"tools/list","id":1}`))
	if err != nil {
		return nil, errors.New("could not load task device tools")
	}
	var catalog struct {
		Result struct {
			Tools []json.RawMessage
		}
	}
	if json.Unmarshal(raw, &catalog) != nil || len(catalog.Result.Tools) == 0 || len(catalog.Result.Tools) > 32 {
		return nil, errors.New("invalid task device tool catalog")
	}
	for _, item := range catalog.Result.Tools {
		var tool struct{ Name string }
		if json.Unmarshal(item, &tool) != nil || !strings.HasPrefix(tool.Name, "multica_") || mux.names[tool.Name] {
			return nil, errors.New("invalid task device tool")
		}
		mux.names[tool.Name] = true
	}
	mux.tools = catalog.Result.Tools
	return mux, nil
}

func (m *deviceToolMux) call(ctx context.Context, raw []byte) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, m.endpoint, bytes.NewReader(raw))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := m.client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxMCPMessageBytes+1))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK || len(data) > maxMCPMessageBytes || !json.Valid(data) {
		return nil, errors.New("invalid task device tool response")
	}
	// The stdio transport requires one JSON message per line.
	var compact bytes.Buffer
	if err := json.Compact(&compact, data); err != nil {
		return nil, err
	}
	return compact.Bytes(), nil
}

func (m *deviceToolMux) forwardClientRequest(ctx context.Context, output io.Writer, raw []byte) (bool, error) {
	if m == nil {
		return false, nil
	}
	var request rpcCall
	if json.Unmarshal(raw, &request) != nil || len(request.ID) == 0 {
		return false, nil
	}
	if request.Method == "tools/list" {
		m.listIDs.Store(string(request.ID), true)
		return false, nil
	}
	if request.Method != "tools/call" || !m.names[request.Params.Name] {
		return false, nil
	}
	callCtx, cancel := context.WithTimeout(ctx, protocol.TestDeviceToolTimeout)
	defer cancel()
	result, err := m.call(callCtx, raw)
	if err != nil {
		return true, writeToolError(output, request.ID, "The task device operation could not complete.")
	}
	_, err = output.Write(append(result, '\n'))
	return true, err
}

func (m *deviceToolMux) forwardDesktopResponses(output io.Writer, input io.Reader) error {
	if m == nil {
		_, err := io.Copy(output, input)
		return err
	}
	scanner := bufio.NewScanner(input)
	scanner.Buffer(make([]byte, 64<<10), maxMCPMessageBytes)
	for scanner.Scan() {
		line := scanner.Bytes()
		var envelope map[string]json.RawMessage
		if json.Unmarshal(line, &envelope) == nil {
			if _, listed := m.listIDs.LoadAndDelete(string(envelope["id"])); listed {
				var result map[string]json.RawMessage
				var desktop []json.RawMessage
				if json.Unmarshal(envelope["result"], &result) == nil && json.Unmarshal(result["tools"], &desktop) == nil {
					combined, err := json.Marshal(append(desktop, m.tools...))
					if err != nil {
						return err
					}
					result["tools"] = combined
					envelope["result"], err = json.Marshal(result)
					if err != nil {
						return err
					}
					line, err = json.Marshal(envelope)
					if err != nil {
						return err
					}
				}
			}
		}
		if _, err := output.Write(append(append([]byte(nil), line...), '\n')); err != nil {
			return err
		}
	}
	return scanner.Err()
}
