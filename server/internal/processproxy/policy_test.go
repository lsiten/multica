package processproxy

import (
	"os"
	"path/filepath"
	"testing"
)

func TestGlobalAndIndependentProxyModes(t *testing.T) {
	for _, tc := range []struct {
		name   string
		json   string
		daemon string
		bypass []string
	}{
		{"daemon bypass and independent services", `{"modes":{"daemon":"direct","ai":"system","application":"direct"}}`, "", []string{"application"}},
		{"system daemon and independent gateway", `{"modes":{"gateway":"direct"}}`, "http://proxy.example:8080", []string{"gateway"}},
		{"global bypass", `{"bypassAll":true,"modes":{"daemon":"system","mirror":"system"}}`, "", []string{"ai", "mirror", "application", "environment", "gateway"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			old := runtimePolicy
			t.Cleanup(func() { runtimePolicy = old })
			t.Setenv("HTTPS_PROXY", "http://proxy.example:8080")
			t.Setenv("http_proxy", "http://proxy.example:8081")
			t.Setenv("NO_PROXY", "internal.example")
			t.Setenv("no_proxy", "internal.example")

			path := filepath.Join(t.TempDir(), "network-proxy.json")
			if err := os.WriteFile(path, []byte(tc.json), 0600); err != nil {
				t.Fatal(err)
			}
			if err := Configure(path); err != nil {
				t.Fatal(err)
			}
			if got := os.Getenv("HTTPS_PROXY"); got != tc.daemon {
				t.Fatalf("daemon HTTPS_PROXY = %q, want %q", got, tc.daemon)
			}

			env := map[string]string{"PATH": "/bin"}
			bypasses := map[string]bool{}
			for _, role := range tc.bypass {
				bypasses[role] = true
			}
			for _, role := range []string{"ai", "mirror", "application", "environment", "gateway"} {
				out := ChildEnvironment(role, env)
				if out["PATH"] != "/bin" {
					t.Errorf("%s lost its launch path", role)
				}
				if bypasses[role] {
					if out["NO_PROXY"] != "*" || out["HTTPS_PROXY"] != "" || out["http_proxy"] != "" || out["no_proxy"] != "" {
						t.Errorf("%s did not bypass both proxy variable forms", role)
					}
				} else if out["HTTPS_PROXY"] != "http://proxy.example:8080" ||
					out["http_proxy"] != "http://proxy.example:8081" || out["NO_PROXY"] != "internal.example" {
					t.Errorf("%s did not receive the inherited proxy", role)
				}
			}
		})
	}
}
