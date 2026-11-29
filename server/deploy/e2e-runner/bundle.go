package e2erunner

import "embed"

const Image = "multica-e2e-runner:0.24.0-7"

//go:embed Dockerfile package.json package-lock.json e2e.config.ts native.config.ts fixture.mjs desktop-preview.sh tests
var BuildContext embed.FS
