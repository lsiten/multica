package agentdesktop

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestDeviceToolsMultiplexOneCatalog(t *testing.T) {
	routed := make(chan rpcCall, 2)
	broker := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var request rpcCall
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			t.Error(err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		switch request.Method {
		case "tools/list":
			io.WriteString(w, `{"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"multica_device_mobile","inputSchema":{"type":"object"}}]}}`)
		case "tools/call":
			routed <- request
			io.WriteString(w, `{"jsonrpc":"2.0","id":3,"result":{"content":[{"type":"text","text":"mobile result"}]}}`)
		default:
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	defer broker.Close()
	mux, err := newDeviceToolMux(t.Context(), broker.URL+"/task")
	if err != nil {
		t.Fatal(err)
	}
	client := strings.NewReader(`{"jsonrpc":"2.0","id":2,"method":"tools/list"}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"multica_device_mobile","arguments":{"platform":"ios"}}}
{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"desktop_snapshot","arguments":{}}}
`)
	var output, desktopInput bytes.Buffer
	if err := forwardClientMessages(t.Context(), client, &output, &desktopInput, nil, false, mux); err != nil {
		t.Fatal(err)
	}
	if len(routed) != 1 || (<-routed).Params.Name != "multica_device_mobile" || strings.Contains(desktopInput.String(), "multica_device_mobile") ||
		!strings.Contains(desktopInput.String(), "desktop_snapshot") || !strings.Contains(output.String(), "mobile result") {
		t.Fatalf("unexpected routing: mobile=%v desktop=%s output=%s", routed, &desktopInput, &output)
	}
	output.Reset()
	err = mux.forwardDesktopResponses(&output, strings.NewReader(`{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"desktop_snapshot","inputSchema":{"type":"object"}}]}}
`))
	if err != nil {
		t.Fatal(err)
	}
	var catalog struct {
		Result struct {
			Tools []struct{ Name string }
		}
	}
	if err := json.Unmarshal(output.Bytes(), &catalog); err != nil {
		t.Fatal(err)
	}
	items := catalog.Result.Tools
	if len(items) != 2 || items[0].Name != "desktop_snapshot" || items[1].Name != "multica_device_mobile" {
		t.Fatalf("expected one combined catalog, got %s", &output)
	}
}
