package appium

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestDriverChecksVisibleAppControlAndReleasesSession(t *testing.T) {
	var released atomic.Bool
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.Method + " " + r.URL.Path {
		case "POST /session":
			fmt.Fprint(w, `{"value":{"sessionId":"session-a"}}`)
		case "POST /session/session-a/execute/sync":
			fmt.Fprint(w, `{"value":{"bundleId":"com.example.qa"}}`)
		case "POST /session/session-a/elements":
			fmt.Fprint(w, `{"value":[{"element-6066-11e4-a52e-4f735466cecf":"target-a"}]}`)
		case "GET /session/session-a/element/target-a/displayed":
			fmt.Fprint(w, `{"value":true}`)
		case "GET /session/session-a/element/target-a/screenshot":
			fmt.Fprint(w, `{"value":"cG5n"}`)
		case "DELETE /session/session-a":
			released.Store(true)
			fmt.Fprint(w, `{"value":null}`)
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	driver := Driver{client: server.Client(), endpoint: server.URL}

	result, err := driver.Check(t.Context(), Request{Platform: "ios", NativeID: "simulator-a", Application: "com.example.qa", ExpectedText: "Settings", Capture: true})

	require.NoError(t, err)
	require.True(t, result.Found)
	require.Equal(t, []byte("png"), result.Screenshot)
	require.True(t, released.Load())
}

func TestDriverRejectsControlsOutsideTheAuthorizedApp(t *testing.T) {
	var queriedOthers atomic.Bool
	var released atomic.Bool
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method + " " + r.URL.Path {
		case "POST /session":
			fmt.Fprint(w, `{"value":{"sessionId":"session-b"}}`)
		case "POST /session/session-b/execute/sync":
			fmt.Fprint(w, `{"value":"other.application"}`)
		case "DELETE /session/session-b":
			released.Store(true)
		default:
			queriedOthers.Store(true)
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	driver := Driver{client: server.Client(), endpoint: server.URL}

	result, err := driver.Check(t.Context(), Request{Platform: "android", NativeID: "emulator-a", Application: "com.example.qa", AndroidActivity: ".Main", ExpectedText: "Settings", TapText: "Enable", Capture: true})

	require.ErrorIs(t, err, ErrDifferentApp)
	require.Empty(t, result)
	require.False(t, queriedOthers.Load())
	require.True(t, released.Load())
}
