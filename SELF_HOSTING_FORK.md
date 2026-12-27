# Deploying lsiten/multica

GitHub Actions builds the fork images; the server only pulls and runs them.
The upstream installer/images do not contain this fork's custom features.

## Build on GitHub

The **Fork Release** workflow runs when a version tag such as `v1.2.3` or
`v1.2.3-rc.1` is pushed to `lsiten/multica`. Ordinary pushes to `main` do not
build images. Enable Actions in the fork if disabled.
It uses `GITHUB_TOKEN` with `packages: write`; no server credentials are needed.
After CI accepts the tagged commit, the image workflow publishes containers and the desktop workflow publishes desktop installers, CLI archives, and an unsigned iPhone IPA to [GitHub Releases](https://github.com/lsiten/multica/releases/latest). Sign the IPA locally before installing it. Server deployment is a separate step. The original Release workflow is skipped in this fork to avoid
duplicate image publishing and desktop releases.

Native amd64 and arm64 runners build the backend, web and optional collaboration images. After all six
builds succeed, matching version and `sha-<full SHA>` manifests are published.
Stable tags update `latest`; prerelease tags do not. Pin both services to the same version;
moving channel tags are not atomically updated.

Commit and push the workflow change before creating a new tag on that commit.
For example, replacing `v1.2.3` with the intended unused release version:

```bash
git tag v1.2.3
git push origin v1.2.3
```

Each tag uses the workflows from its own commit. Retry a failed build with
GitHub's **Re-run failed jobs** action. If the code needs a fix, publish the
fix under a new version and keep the previous tag.

The macOS checks, desktop installers and standalone CLI builds default to
`macos-15` on Apple silicon. If hosted jobs time out waiting for a runner,
set the repository Actions variable `MULTICA_MACOS_RUNNER` to another supported
macOS label, such as `macos-26`, and retry the failed jobs. Both Intel and
Apple silicon installers are built on either host. The iPhone build uses
`macos-latest` for its Xcode toolchain.

Wait for **Fork Images** to succeed before deploying. New GHCR packages can be
private: make them public in package settings for anonymous pulls, or log the
server into GHCR using a credential with `read:packages`. Never commit registry
credentials or pass them as command-line arguments.

## Deploy or update

Back up the database first. Update the server checkout and explicitly update
the existing `.env` (old values still override defaults):

```dotenv
MULTICA_BACKEND_IMAGE=ghcr.io/lsiten/multica-backend
MULTICA_WEB_IMAGE=ghcr.io/lsiten/multica-web
MULTICA_IMAGE_TAG=latest
FRONTEND_ORIGIN=https://multica.lene.fun
MULTICA_APP_URL=https://multica.lene.fun
MULTICA_PUBLIC_URL=https://multica.lene.fun
```

The public deployment is `https://multica.lene.fun`. Keep the web container's
`REMOTE_API_URL=http://backend:8080` for internal requests; do not point it back
at the public reverse proxy. Route `/api/`, `/auth/`, and `/ws` (with WebSocket
upgrade) to the backend, and page requests to the web container. Keep existing
working reverse-proxy rules when upgrading. The production iPhone client and CLI default to the same public origin.

### Route published applications

Use [application-gateway.conf](deploy/nginx/application-gateway.conf) in the
Nginx locations that serve published applications. Copy it to
`/etc/nginx/snippets/multica-application-gateway.conf` in the proxy container
and define this map once in the `http` context:

```nginx
map $http_upgrade $multica_app_connection {
    default upgrade;
    ''      close;
}
```

With `MULTICA_APPLICATION_ORIGIN` unset, include
[application-path.conf](deploy/nginx/application-path.conf) in the existing
Multica server block. Set its upstream to the same backend address as the
existing `/api` location. Keep the full request URI and original Host so the
backend can match the public origin and application endpoint.

Keep WebSocket upgrades enabled on `/api/daemon/runtimes/.../applications/tunnel/`
on the main Multica host so the runtime can connect to the gateway.

Apps such as Easel use root-relative paths for assets and APIs. Serve them
from a dedicated application origin, for example
`MULTICA_APPLICATION_ORIGIN=https://apps.multica.example.com`. Point the wildcard
DNS record `*.apps.multica.example.com` to the proxy and configure a matching TLS
certificate. In the TLS server block for `*.apps.multica.example.com`, use the
gateway snippet in `location /` with the same backend upstream. That host
serves each endpoint at its own root, including its `/assets/` and `/api/`
requests. Open the app again from Multica after switching origins to get a
launch link for the new host.

Validate changes with `nginx -t` before reloading. For a published endpoint,
a GET to its `/.__multica/launch` path without a ticket should return the
gateway's plain-text HTTP 401. Then open it from Multica to verify the
authenticated page, an asset, and an API request.

### Install or upgrade the containers

Replace `latest` with the successful version tag (for example `v1.2.3`) to pin
both services. Old `multica-ai` image names and the previous `main` tag must be
replaced in existing `.env` files. Then run:

```bash
make selfhost
```

This pulls both application images before updating containers, and runs pending
migrations before starting the backend. Pull failures stop deployment without
falling back to compilation. Existing `.env` and data volumes are retained.
This command does not pull Git changes for you. `make selfhost-images` is equivalent.

With an already configured `.env`, the equivalent direct Compose entry is:

```bash
docker compose -f docker-compose.selfhost.yml pull
docker compose -f docker-compose.selfhost.yml up -d --no-build
```

The application services use prebuilt images; no compilation runs on the server.
The backend image includes `server/migrations`, including notification-bot
migrations 451–454; startup aborts if a migration fails.

## Notification bots

Set `MULTICA_NOTIFICATION_SECRET_KEY` in the server's `.env` before deployment.
Generate it once with `openssl rand -base64 32`, keep it private and back it up.
Do not replace an existing key: saved bot credentials depend on it. Without this
key the app can start, but notification bots remain unavailable. Configure
`MULTICA_APP_URL` with the public HTTPS URL for links in notifications.

## Optional local build

```bash
make selfhost-build
```

Only use this on a machine with sufficient build resources. It uses the explicit
`docker-compose.selfhost.build.yml` override. Normal deployment never compiles.

Do not use `down -v` during an upgrade: it deletes the database/upload volumes.
Inspect startup failures with:

```bash
docker compose -f docker-compose.selfhost.yml logs --tail=150 backend
```
