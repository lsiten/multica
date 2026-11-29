package sandboxtest

const managedDockerConfig = `[server]
host = "0.0.0.0"
port = 8090
api_key = %q

[proxy]
resolve_internal = true

[runtime]
type = "docker"
execd_image = %q

[egress]
image = %q
mode = "dns+nft"

[docker]
network_mode = "bridge"
host_ip = "host.docker.internal"
publish_host = "127.0.0.1"
no_new_privileges = true

[ingress]
mode = "direct"
`
