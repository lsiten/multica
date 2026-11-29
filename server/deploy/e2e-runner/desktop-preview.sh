#!/bin/sh
set -eu

if [ "${MULTICA_E2E_PREVIEW:-}" != 1 ]; then
    exec "$@"
fi

mkdir -p .e2e
(
    while :; do
        if scrot --overwrite .e2e/multica-preview.tmp.png; then
            mv -f .e2e/multica-preview.tmp.png .e2e/multica-preview.png
        fi
        sleep 1
    done
) >/dev/null 2>&1 &
sampler=$!
trap 'kill "$sampler" 2>/dev/null || true; wait "$sampler" 2>/dev/null || true' EXIT
"$@"
