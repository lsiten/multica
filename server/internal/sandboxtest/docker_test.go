package sandboxtest

import "testing"

func TestManagedDockerEndpointStaysOnTheRuntimeHost(t *testing.T) {
	tests := []struct {
		platform, endpoint string
		want               bool
	}{
		{"linux", "unix:///var/run/docker.sock", true},
		{"darwin", "unix:///Users/qa/.colima/default/docker.sock", true},
		{"windows", "npipe:////./pipe/dockerDesktopLinuxEngine", true},
		{"windows", "npipe:////remote/pipe/docker_engine", false},
		{"windows", "npipe:////./pipe/../docker_engine", false},
		{"linux", "ssh://remote.example.test", false},
		{"linux", "tcp://127.0.0.1:2375", false},
	}
	for _, tt := range tests {
		t.Run(tt.endpoint, func(t *testing.T) {
			if got := localDockerEndpoint(tt.platform, tt.endpoint); got != tt.want {
				t.Fatalf("localDockerEndpoint(%q, %q) = %v, want %v", tt.platform, tt.endpoint, got, tt.want)
			}
		})
	}
}
